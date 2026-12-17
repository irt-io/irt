import { encodeClient, type Entity, type Kind, type Quat, type World } from "@irtio/protocol";
import { defineHistory, defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";
import { createTestHost, testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { body, castRay, type Contacts, physics, RAPIER } from "./rapier2d.js";
import * as P3 from "./rapier3d.js";

const Box = entity("box", { x: "f32", y: "f32", angle: "angle" });
const Wall = entity("wall", { x: "f32", y: "f32", w: "f32", h: "f32" });
const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool" });

interface Input {
  dx: number;
  jump: boolean;
}

const stepper = physics<Input>({
  gravity: { x: 0, y: -10 },
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || Math.abs(i.dx) > 1 || typeof i.jump !== "boolean") throw new TypeError("input is { dx, jump }");
    return { dx: i.dx, jump: i.jump };
  },
  bodies: [
    body(Box, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
    body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
    body(Runner, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
      player: (r) => r.owner,
      character: (c) => c.enableSnapToGround(0.1),
      control({ entity: r, move }, input, dt) {
        if (!input) return;
        r.vy = input.jump && r.grounded ? 8 : r.vy - 20 * dt;
        r.grounded = move(input.dx * 5 * dt, r.vy * dt);
        if (r.grounded && r.vy < 0) r.vy = 0;
      },
    }),
  ],
});

const schema = defineSchema({ entities: [Box, Wall, Runner] });

const boxes = defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onCreate({ room }) {
    room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 });
    room.entities.create(Box, { x: 0, y: 4 });
    room.entities.create(Box, { x: 0.2, y: 8 });
  },
});

const boxesIn = (room: { entities: { all(k: typeof Box): Iterable<RoomEntity<typeof Box>> } }) =>
  [...room.entities.all(Box)].map((b) => ({ x: b.x, y: b.y, angle: b.angle }));

describe("rooms with physics", () => {
  it("drops bodies onto the ground and stacks them, the same way every time", async () => {
    const host = createTestHost(boxes);
    await host.room("a").wake();
    await host.room("b").wake();
    await host.tick(120);
    const [lower, upper] = boxesIn(host.room("a").live);
    expect(lower!.y).toBeCloseTo(0.5, 1);
    expect(upper!.y).toBeCloseTo(1.5, 1);
    expect(Math.abs(upper!.x)).toBeLessThan(0.6);
    expect(boxesIn(host.room("b").live)).toEqual(boxesIn(host.room("a").live));
  });

  it("stops stepping while every body sleeps and steps again when one is moved", async () => {
    const room = testRoom(boxes);
    await room.wake();
    await room.host.tick(300);
    const world = stepper.rapierWorld(room.live.entities)!;
    const step = vi.spyOn(world, "step");
    await room.host.tick(10);
    expect(step).not.toHaveBeenCalled();

    const box = [...room.live.entities.all(Box)][1]!;
    box.y = 5;
    await room.host.tick();
    expect(step).toHaveBeenCalledTimes(1);
    expect(box.y).toBeLessThan(5);
  });

  it("lets a body lying at an angle fall asleep, and stops changing its fields", async () => {
    const Plank = entity("plank", { x: "f32", y: "f32", angle: "angle" });
    const planks = physics({
      gravity: { x: 0, y: -10 },
      bodies: [
        body(Plank, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.25, 0.6) }),
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
      ],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Plank, Wall] }),
        tickRate: 30,
        stepper: planks,
        onCreate({ room }) {
          room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 });
          room.entities.create(Plank, { x: 0, y: 0.3, angle: Math.PI / 2 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(90);
    const plank = [...room.live.entities.all(Plank)][0]!;
    const world = planks.rapierWorld(room.live.entities)!;
    const at = { x: plank.x, y: plank.y, angle: plank.angle };
    const step = vi.spyOn(world, "step");
    await room.host.tick(10);
    expect(step).not.toHaveBeenCalled();
    expect({ x: plank.x, y: plank.y, angle: plank.angle }).toEqual(at);
  });

  it("removes the body of a deleted entity", async () => {
    const room = testRoom(boxes);
    await room.wake();
    await room.host.tick(60);
    const [lower] = [...room.live.entities.all(Box)];
    room.live.entities.delete(lower!);
    await room.host.tick(60);
    expect(boxesIn(room.live)[0]!.y).toBeCloseTo(0.5, 1);
    expect(stepper.rapierWorld(room.live.entities)!.bodies.len()).toBe(2);
  });

  it("keeps a separate world for each room in a room host", async () => {
    const host = createTestHost(
      defineRoom({
        schema,
        tickRate: 30,
        stepper,
        onCreate({ room }) {
          room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 });
          if (room.id === "high") room.entities.create(Box, { x: 0, y: 20 });
        },
      }),
    );
    await host.room("high").wake();
    await host.room("empty").wake();
    await host.tick(10);
    const high = stepper.rapierWorld(host.room("high").live.entities)!;
    const empty = stepper.rapierWorld(host.room("empty").live.entities)!;
    expect(high).not.toBe(empty);
    expect(high.bodies.len()).toBe(2);
    expect(empty.bodies.len()).toBe(1);
    expect(boxesIn(host.room("high").live)[0]!.y).toBeLessThan(20);
  });

  it("frees a room's world when the room leaves its room host", async () => {
    const room = testRoom(boxes);
    await room.wake();
    await room.host.tick();
    const entities = room.live.entities;
    expect(stepper.rapierWorld(entities)).toBeDefined();
    await room.hibernate();
    expect(stepper.rapierWorld(entities)).toBeUndefined();
  });

  it("leaves a collider description a fixed kind shares with a dynamic one as it was", async () => {
    const Floor = entity("floor", { x: "f32", y: "f32" });
    const shared = RAPIER.ColliderDesc.cuboid(0.5, 0.5).setDensity(2);
    const both = physics({
      gravity: { x: 0, y: -10 },
      bodies: [body(Floor, { type: "fixed", colliders: () => shared }), body(Box, { type: "dynamic", colliders: () => shared })],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Floor, Box] }),
        tickRate: 30,
        stepper: both,
        onCreate({ room }) {
          room.entities.create(Floor, { x: 0, y: -0.5 });
          room.entities.create(Box, { x: 0, y: 3 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(60);
    const box = [...room.live.entities.all(Box)][0]!;
    expect(box.y).toBeCloseTo(0.5, 1);
    expect(both.bodyOf(room.live.entities, box)!.mass()).toBeCloseTo(2, 3);
  });

  it("rejects kinds whose pose fields physics can't own", () => {
    const Owned = entity("owned", { x: "f32", y: "f32" }, { writable: ["x"] });
    expect(() => physics({ gravity: { x: 0, y: 0 }, bodies: [body(Owned, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(1) })] })).toThrow(
      "owned.x is writable",
    );
    const Half = entity("half", { x: "f32", y: "f32", vx: "f32" });
    expect(() => physics({ gravity: { x: 0, y: 0 }, bodies: [body(Half, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(1) })] })).toThrow(
      "half has vx but not vy",
    );
    const Flat = entity("flat", { x: "f32", y: "f32", angle: "f32" });
    expect(() => physics({ gravity: { x: 0, y: 0 }, bodies: [body(Flat, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(1) })] })).toThrow(
      "flat.angle must be an angle field to hold a body's rotation",
    );
  });
});

describe("room code waking sleeping bodies", () => {
  const Puck = entity("puck", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32" });
  const Floor = entity("floor", { x: "f32", y: "f32", h: "f32" });
  const Gate = entity("gate", { x: "f32", y: "f32" });
  const table = physics({
    gravity: { x: 0, y: -10 },
    bodies: [
      body(Puck, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
      body(Floor, { type: "fixed", colliders: (f) => RAPIER.ColliderDesc.cuboid(20, f.h / 2), shapeKey: (f) => f.h }),
      body(Gate, { type: "kinematic", colliders: () => RAPIER.ColliderDesc.cuboid(0.25, 0.25) }),
    ],
  });
  const room = defineRoom({
    schema: defineSchema({ entities: [Puck, Floor, Gate] }),
    tickRate: 30,
    stepper: table,
    onCreate({ room }) {
      room.entities.create(Floor, { x: 0, y: -0.5, h: 1 });
      room.entities.create(Puck, { x: 0, y: 0.5 });
      room.entities.create(Gate, { x: 10, y: 5 });
    },
  });

  /** A room whose puck and gate have come to rest and sleep, and a spy on its world's step. */
  async function asleep() {
    const t = testRoom(room);
    await t.wake();
    await t.host.tick(150);
    const world = table.rapierWorld(t.live.entities)!;
    const step = vi.spyOn(world, "step");
    await t.host.tick(5);
    expect(step).not.toHaveBeenCalled();
    const puck = [...t.live.entities.all(Puck)][0]!;
    const gate = [...t.live.entities.all(Gate)][0]!;
    return { t, world, step, puck, gate, body: () => table.bodyOf(t.live.entities, puck)! };
  }

  it("moves a puck by an impulse from room code after every body has slept, then goes idle again", async () => {
    const { t, step, puck, body } = await asleep();
    const x = puck.x;
    body().applyImpulse({ x: 5, y: 0 }, true);
    await t.host.tick(30);
    expect(puck.x).toBeGreaterThan(x + 1);
    await t.host.tick(150);
    expect(body().isSleeping()).toBe(true);
    step.mockClear();
    await t.host.tick(5);
    expect(step).not.toHaveBeenCalled();
  });

  it("moves a sleeping puck by a force from room code", async () => {
    const { t, puck, body } = await asleep();
    const x = puck.x;
    body().addForce({ x: 300, y: 0 }, true);
    await t.host.tick(30);
    expect(puck.x).toBeGreaterThan(x + 1);
  });

  it("moves a sleeping puck by a velocity room code sets on its body", async () => {
    const { t, puck, body } = await asleep();
    const x = puck.x;
    body().setLinvel({ x: 5, y: 0 }, true);
    await t.host.tick(30);
    expect(puck.x).toBeGreaterThan(x + 1);
  });

  it("steps a puck room code wakes with wakeUp() after changing it", async () => {
    const { t, puck, body } = await asleep();
    body().setGravityScale(-1, false);
    body().wakeUp();
    await t.host.tick(10);
    expect(puck.y).toBeGreaterThan(1);
  });

  it("moves a sleeping kinematic body given a next pose with Rapier's setNextKinematicTranslation", async () => {
    const { t, gate } = await asleep();
    table.bodyOf(t.live.entities, gate)!.setNextKinematicTranslation({ x: 12, y: 5 });
    await t.host.tick();
    expect(gate.x).toBe(12);
  });

  it("moves a sleeping puck by its velocity fields", async () => {
    const { t, step, puck } = await asleep();
    const x = puck.x;
    puck.vx = 5;
    await t.host.tick(30);
    expect(step).toHaveBeenCalled();
    expect(puck.x).toBeGreaterThan(x + 1);
  });

  it("drops a body added while every body sleeps", async () => {
    const { t } = await asleep();
    const added = t.live.entities.create(Puck, { x: 5, y: 5 });
    await t.host.tick(30);
    expect(added.y).toBeLessThan(1);
  });

  it("drops a sleeping puck whose floor's shape changes under it", async () => {
    const { t, puck } = await asleep();
    [...t.live.entities.all(Floor)][0]!.h = 0.2;
    await t.host.tick(30);
    expect(puck.y).toBeCloseTo(0.1, 1);
  });

  it("goes idle with a body room code disabled while it was awake", async () => {
    const t = testRoom(room);
    await t.wake();
    await t.host.tick();
    const puck = [...t.live.entities.all(Puck)][0]!;
    puck.y = 5;
    await t.host.tick();
    const b = table.bodyOf(t.live.entities, puck)!;
    expect(b.isSleeping()).toBe(false);
    b.setEnabled(false);
    await t.host.tick(150);
    const step = vi.spyOn(table.rapierWorld(t.live.entities)!, "step");
    await t.host.tick(5);
    expect(step).not.toHaveBeenCalled();
  });

  it("stays idle after an impulse room code applies without waking the body", async () => {
    const { t, step, body } = await asleep();
    body().applyImpulse({ x: 5, y: 0 }, false);
    await t.host.tick(5);
    expect(step).not.toHaveBeenCalled();
  });
});

describe("saving the world", () => {
  // No velocity fields: a sliding puck's speed lives only in the Rapier world.
  const Puck = entity("puck", { x: "f32", y: "f32" });
  const pucks = physics({
    gravity: { x: 0, y: -10 },
    bodies: [
      body(Puck, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.ball(0.5).setFriction(0),
        body: (d) => d.setLinvel(3, 6),
      }),
      body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2).setFriction(0) }),
    ],
  });
  const def = defineRoom({
    schema: defineSchema({ entities: [Puck, Wall] }),
    tickRate: 30,
    stepper: pucks,
    onCreate({ room }) {
      room.entities.create(Wall, { x: 0, y: -0.5, w: 1000, h: 1 });
      room.entities.create(Puck, { x: 0, y: 2 });
    },
  });
  const puckIn = (room: { entities: { all(k: typeof Puck): Iterable<RoomEntity<typeof Puck>> } }) => {
    const p = [...room.entities.all(Puck)][0]!;
    return { x: p.x, y: p.y };
  };

  it("restores positions and velocities across hibernation", async () => {
    const host = createTestHost(def);
    const kept = host.room("kept");
    const slept = host.room("slept");
    await kept.wake();
    await slept.wake();
    const byTick = new Map<number, { x: number; y: number }>();
    const record = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await host.tick();
        byTick.set(kept.live.tick, puckIn(kept.live));
      }
    };
    await record(20);
    expect(puckIn(slept.live)).toEqual(byTick.get(slept.live.tick));

    await slept.hibernate();
    expect(slept.stored().stepper).toBeInstanceOf(Uint8Array);
    await slept.wake();
    const from = slept.live.tick;
    await record(30);
    const to = slept.live.tick;
    expect(to - from).toBeGreaterThanOrEqual(30);
    expect(puckIn(slept.live)).toEqual(byTick.get(to));
    expect(byTick.get(to)!.x).toBeGreaterThan(byTick.get(from)!.x + 2);
  });

  it("moves restored bodies to entities written after the save and makes bodies for new ones", async () => {
    const room = testRoom(def);
    await room.wake();
    await room.host.tick(5);
    await room.hibernate();
    await room.wake();
    // Room state since the last base: a crash restarts from the base plus the log.
    const puck = [...room.live.entities.all(Puck)][0]!;
    puck.x = 100;
    room.live.entities.create(Puck, { x: -50, y: 5 });
    await room.host.tick();
    await room.host.crash();
    await room.host.tick();
    const [moved, made] = [...room.live.entities.all(Puck)];
    expect(moved!.x).toBeGreaterThan(100);
    expect(made!.x).toBeGreaterThan(-50);
    expect(made!.y).not.toBe(5);
    expect(pucks.rapierWorld(room.live.entities)!.bodies.len()).toBe(3);
  });
});

describe("prediction", () => {
  const run = defineRoom({
    schema,
    tickRate: 30,
    stepper,
    onCreate({ room }) {
      room.entities.create(Wall, { x: 0, y: -0.5, w: 100, h: 1 });
      room.entities.create(Wall, { x: 12, y: 2, w: 1, h: 4 });
    },
    onJoin(conn, { room }) {
      room.entities.create(Runner, { owner: conn.player, x: conn.player === "bob" ? 6 : 0, y: 1 });
    },
  });
  const mine = (r: { player: string; entities: { all(k: typeof Runner): Iterable<Entity<typeof Runner>> } }) =>
    [...r.entities.all(Runner)].find((e) => e.owner === r.player);

  it("predicts a character exactly when the room gets the same inputs", async () => {
    const t = testRoom(run);
    const alice = await t.connect({ player: "alice" });
    let tick = 0;
    let dx = 1;
    const me = alice.predict(stepper, {
      find: mine,
      sample: () => ({ dx, jump: dx > 0 && ++tick % 40 === 0 }),
    });
    await t.host.tick(150);
    dx = 0;
    await t.host.tick(60);
    const room = mine({ player: "alice", entities: t.live.entities })!;
    // Against the wall at x = 12, less its half width and the character's.
    expect(room.x).toBeCloseTo(11.1, 1);
    expect(me.mispredictions).toBe(0);
    expect(me.settled).toBe(true);
    expect(me.entity!.x).toBe(room.x);
    expect(me.entity!.y).toBe(room.y);
  });

  it("passes the determinism check walking and jumping into a wall", async () => {
    const t = testRoom(run);
    const alice = await t.connect({ player: "alice" });
    await t.checkDeterminism({ clients: [alice], find: mine, input: (tick) => ({ dx: tick < 150 ? 1 : 0, jump: tick % 40 === 0 }), ticks: 210 });
    expect(mine({ player: "alice", entities: t.live.entities })!.x).toBeCloseTo(11.1, 1);
  });

  it("collides the predicted character with other players as kinematic proxies", async () => {
    const t = testRoom(run);
    const alice = await t.connect({ player: "alice" });
    await t.connect({ player: "bob" });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: 1, jump: false }) });
    await t.host.tick(90);
    const room = mine({ player: "alice", entities: t.live.entities })!;
    expect(room.x).toBeCloseTo(6 - 0.8, 1);
    expect(me.entity!.x).toBe(room.x);
    expect(me.mispredictions).toBe(0);
  });
});

describe("riding kinematic platforms", () => {
  const Lift = entity("lift", { x: "f32", y: "f32", swing: "f32" });
  const Rider = entity("rider", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool", carry: "bool" });
  /** Where a lift is at a tick: swinging `swing` metres either side of x = 0. */
  const liftAt = (l: { swing: number }, tick: number, dt: number) => ({ x: l.swing * Math.sin(tick * dt * 2), y: 0 });
  const steps = (order: "lift first" | "rider first" = "lift first") => {
    const lift = body(Lift, {
      type: "kinematic",
      colliders: () => RAPIER.ColliderDesc.cuboid(2, 0.25),
      control: ({ entity: l, body: b, tick }, _input, dt) => b.setNextKinematicTranslation(liftAt(l, tick, dt)),
    });
    const rider = body(Rider, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
      player: (r) => r.owner,
      control({ entity: r, body: b, world, move }, input: { dx: number; jump: boolean } | undefined, dt) {
        const i = input ?? { dx: 0, jump: false };
        const from = b.translation();
        r.vy = i.jump && r.grounded ? 8 : r.vy - 20 * dt;
        // Passes up through a lift from below, and lands on it from above. Worked out before the
        // move, since Rapier can't be called back into while its query runs.
        const below = new Set<number>();
        world.forEachCollider((c) => {
          if (c.parent()!.bodyType() === RAPIER.RigidBodyType.KinematicPositionBased && c.parent() !== b && c.translation().y + 0.25 > from.y - 0.7 + 0.01) below.add(c.handle);
        });
        r.grounded = move(i.dx * 5 * dt, r.vy * dt, (c) => !below.has(c.handle));
        if (r.grounded && r.vy < 0) r.vy = 0;
        if (!r.carry || !r.grounded) return;
        const to = b.nextTranslation();
        const hit = world.castRay(new RAPIER.Ray({ x: to.x, y: to.y - 0.7 }, { x: 0, y: -1 }), 0.1, true, undefined, undefined, undefined, b);
        const under = hit?.collider.parent();
        if (!under || under.bodyType() !== RAPIER.RigidBodyType.KinematicPositionBased) return;
        const now = under.translation();
        const next = under.nextTranslation();
        b.setNextKinematicTranslation({ x: to.x + next.x - now.x, y: to.y + next.y - now.y });
      },
    });
    return physics({ gravity: { x: 0, y: 0 }, bodies: order === "lift first" ? [lift, rider] : [rider, lift] });
  };
  const ride = (stepper: ReturnType<typeof steps>, rider: { carry: boolean; y?: number; vy?: number; swing?: number } = { carry: true }) =>
    defineRoom({
      schema: defineSchema({ entities: [Lift, Rider] }),
      tickRate: 30,
      stepper,
      onCreate({ room }) {
        room.entities.create(Lift, { x: 0, y: 0, swing: rider.swing ?? 2 });
      },
      onJoin(conn, { room }) {
        room.entities.create(Rider, { owner: conn.player, x: 0, y: rider.y ?? 0.25 + 0.7 + 0.01, vy: rider.vy ?? 0, carry: rider.carry });
      },
    });
  const riderIn = (r: { entities: { all(k: typeof Rider): Iterable<Entity<typeof Rider>> } }) => [...r.entities.all(Rider)][0]!;
  const liftIn = (r: { entities: { all(k: typeof Lift): Iterable<Entity<typeof Lift>> } }) => [...r.entities.all(Lift)][0]!;

  it("predicts a character riding a lift its control moves, with no corrections over a slow link", async () => {
    const stepper = steps();
    const t = testRoom(ride(stepper));
    const alice = await t.connect({ player: "alice", network: { rttMs: 150, jitterMs: 20 } });
    let tick = 0;
    const me = alice.predict(stepper, { find: (r) => riderIn(r), sample: () => ({ dx: ++tick % 60 < 10 ? 1 : 0, jump: false }) });
    // Long enough for the first pings to settle the lead.
    await t.host.tick(60);
    const before = me.mispredictions;
    await t.host.tick(240);
    expect(me.mispredictions - before).toBe(0);
    // Still on the lift after swinging with it.
    const room = riderIn(t.live);
    expect(room.grounded).toBe(true);
    expect(Math.abs(room.x - liftIn(t.live).x)).toBeLessThan(2);
  });

  it("runs control kind by kind in the order of bodies, so a rider reads the lift's move for the tick", async () => {
    for (const order of ["lift first", "rider first"] as const) {
      const t = testRoom(ride(steps(order)));
      await t.connect({ player: "alice" });
      await t.host.tick(45);
      const off = riderIn(t.live).x - liftIn(t.live).x;
      // Listed after the lift, the rider keeps its spot; before it, it reads last tick's move and slips.
      if (order === "lift first") expect(Math.abs(off)).toBeLessThan(1e-4);
      else expect(Math.abs(off)).toBeGreaterThan(0.01);
    }
  });

  it("doesn't carry a character by a kinematic body's velocity, only by what its control does", async () => {
    const t = testRoom(ride(steps(), { carry: false }));
    await t.connect({ player: "alice" });
    await t.host.tick(60);
    // Rapier's controller would carry it by the lift's last move on some ticks.
    expect(riderIn(t.live).x).toBe(0);
    expect(riderIn(t.live).grounded).toBe(true);
  });

  it("passes a character up through colliders move's filter rejects and lands it on them", async () => {
    // Starts under a still lift, rising fast enough to clear it.
    const t = testRoom(ride(steps(), { carry: true, y: -1.5, vy: 12, swing: 0 }));
    await t.connect({ player: "alice" });
    await t.host.tick(60);
    expect(riderIn(t.live).grounded).toBe(true);
    expect(riderIn(t.live).y).toBeCloseTo(0.25 + 0.7, 1);
  });
});

describe("characters", () => {
  it("keeps an idle box-shaped character that snaps to the ground still", async () => {
    const Boxy = entity("boxy", { x: "f32", y: "f32", vy: "f32" });
    const boxy = physics({
      gravity: { x: 0, y: -10 },
      bodies: [
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Boxy, {
          type: "character",
          colliders: () => RAPIER.ColliderDesc.cuboid(0.4, 0.8),
          character: (c) => c.enableSnapToGround(0.1),
          control({ entity: b, move }, _input, dt) {
            b.vy -= 20 * dt;
            if (move(0, b.vy * dt) && b.vy < 0) b.vy = 0;
          },
        }),
      ],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Wall, Boxy] }),
        tickRate: 30,
        stepper: boxy,
        onCreate({ room }) {
          // Two floors that meet under the character, as tiles do.
          room.entities.create(Wall, { x: -5, y: -0.5, w: 10, h: 1 });
          room.entities.create(Wall, { x: 5, y: -0.5, w: 10, h: 1 });
          room.entities.create(Boxy, { x: 0.1, y: 0.9 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(30);
    const b = [...room.live.entities.all(Boxy)][0]!;
    const heights = new Set<number>();
    for (let i = 0; i < 30; i++) {
      await room.host.tick();
      heights.add(b.y);
    }
    expect(b.y).toBeCloseTo(0.8, 1);
    expect([...heights]).toEqual([b.y]);
  });
});

describe("predicting a dynamic body", () => {
  const Car = entity("car", { owner: "string", x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32" });
  const cars = physics<{ throttle: number; steer: number }>({
    gravity: { x: 0, y: 0 },
    bodies: [
      body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
      body(Car, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.cuboid(2, 1).setRestitution(0.3).setFriction(0.2),
        body: (d) => d.setLinearDamping(0.15).setAngularDamping(2),
        player: (c) => c.owner,
        control({ body: b }, input) {
          const a = b.rotation();
          b.applyImpulse({ x: Math.cos(a) * (input?.throttle ?? 0) * 4, y: Math.sin(a) * (input?.throttle ?? 0) * 4 }, true);
          b.setAngvel((input?.steer ?? 0) * 1.5, true);
        },
      }),
    ],
  });
  const track = (walls: boolean) =>
    defineRoom({
      schema: defineSchema({ entities: [Wall, Car] }),
      tickRate: 30,
      stepper: cars,
      onCreate({ room }) {
        if (walls) room.entities.create(Wall, { x: 30, y: 0, w: 1, h: 40 });
      },
      onJoin(conn, { room }) {
        room.entities.create(Car, { owner: conn.player });
      },
    });
  const mineCar = (r: { player: string; entities: { all(k: typeof Car): Iterable<Entity<typeof Car>> } }) =>
    [...r.entities.all(Car)].find((c) => c.owner === r.player);

  it("predicts a lone rotating car with no corrections", async () => {
    const t = testRoom(track(false));
    const alice = await t.connect({ player: "alice" });
    let n = 0;
    const me = alice.predict(cars, { find: mineCar, sample: () => ({ throttle: 1, steer: Math.sin(n++ / 20) }) });
    await t.host.tick(300);
    expect(me.mispredictions).toBe(0);
    const car = mineCar({ player: "alice", entities: t.live.entities })!;
    expect(Math.abs(car.angle)).toBeGreaterThan(0);
  });

  it("carries another car on from where it would be at the predicted tick, so ramming it mispredicts by centimetres", async () => {
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Car] }),
        tickRate: 30,
        stepper: cars,
        onJoin(conn, { room }) {
          room.entities.create(Car, { owner: conn.player, x: conn.player === "alice" ? -12 : 0 });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 150 } });
    const bob = await t.connect({ player: "bob" });
    bob.predict(cars, { find: mineCar, sample: () => ({ throttle: 0.5, steer: 0 }) });
    const me = alice.predict(cars, { find: mineCar, sample: () => ({ throttle: 1, steer: 0 }) });
    let worst = 0;

    me.addEventListener("mispredict", ({ detail: m }) => (worst = Math.max(worst, Math.abs(m.delta.x ?? 0))));
    await t.host.tick(150);
    const a = mineCar({ player: "alice", entities: t.live.entities })!;
    const b = mineCar({ player: "bob", entities: t.live.entities })!;
    // Alice caught up with Bob and is pushing him.
    expect(b.vx).toBeGreaterThan(0);
    expect(a.x).toBeLessThan(b.x);
    // At 150 ms a proxy at its last pose is 4 m behind. Measured 0.1 m posed from its velocity
    // fields and carried on by the steps, against 1 m re-posed by extrapolation before every step.
    expect(worst).toBeLessThan(0.3);
  });

  it("corrects a car only around its impacts with a wall, not while it slides along it", async () => {
    const t = testRoom(track(true));
    const alice = await t.connect({ player: "alice" });
    const me = alice.predict(cars, { find: mineCar, sample: () => ({ throttle: 1, steer: 0.1 }) });
    await t.host.tick(200);
    // Rapier's contact solver keeps impulses from the last step, which a replay doesn't restore.
    expect(me.mispredictions).toBeLessThan(20);
    const atImpacts = me.mispredictions;
    const car = mineCar({ player: "alice", entities: t.live.entities })!;
    expect(car.x).toBeGreaterThan(25);
    await t.host.tick(60);
    expect(me.mispredictions).toBe(atImpacts);
  });
});

describe("accurate contacts", () => {
  const Car = entity("car", { owner: "string", x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32" });
  type Drive = { throttle: number; steer: number };
  /** A clock for `performance.now()` that each step of a car moves on by `stepMs`. */
  const clock = { now: 0, stepMs: 0 };
  const cars = (contacts: Contacts) =>
    physics<Drive>({
      gravity: { x: 0, y: 0 },
      contacts,
      bodies: [
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Car, {
          type: "dynamic",
          colliders: () => RAPIER.ColliderDesc.cuboid(2, 1).setRestitution(0.3).setFriction(0.2),
          body: (d) => d.setLinearDamping(0.15).setAngularDamping(2),
          player: (c) => c.owner,
          control({ body: b }, input) {
            clock.now += clock.stepMs;
            const a = b.rotation();
            b.applyImpulse({ x: Math.cos(a) * (input?.throttle ?? 0) * 4, y: Math.sin(a) * (input?.throttle ?? 0) * 4 }, true);
            b.setAngvel((input?.steer ?? 0) * 1.5, true);
          },
        }),
      ],
    });
  const track = (stepper: ReturnType<typeof cars>) =>
    defineRoom({
      schema: defineSchema({ entities: [Wall, Car] }),
      tickRate: 30,
      stepper,
      onCreate({ room }) {
        room.entities.create(Wall, { x: 30, y: 0, w: 1, h: 40 });
      },
      onJoin(conn, { room }) {
        room.entities.create(Car, { owner: conn.player });
      },
    });
  const mineCar = (r: { player: string; entities: { all(k: typeof Car): Iterable<Entity<typeof Car>> } }) =>
    [...r.entities.all(Car)].find((c) => c.owner === r.player);

  /** A prediction world of the given entities, as `predict` makes one, with the car as the predicted entity. */
  const predictionOf = (entities: Entity[]) => {
    const world = {
      all: (kind: unknown) => entities.filter((e) => e.kind === kind),
      get: (id: number) => entities.find((e) => e.id === id),
      predicted: entities.find((e) => e.kind === Car),
      stateTick: 0,
      live: true,
    };
    return world as typeof world & World;
  };
  const carAt = (x: number) => ({ id: 2, kind: Car, owner: "alice", x, y: 0, angle: 0, vx: 0, vy: 0, spin: 0 }) as unknown as Entity<typeof Car>;
  const wall = { id: 1, kind: Wall, x: 3, y: 0, w: 1, h: 20 } as unknown as Entity;
  const fields = ["x", "y", "angle", "vx", "vy", "spin"] as const;
  const pushing = new Map([["alice", { throttle: 1, steer: 0 }]]);

  /**
   * Runs a room's world, and a prediction of it that replays from the room's state of each tick
   * through the 4 ticks after it, as at about 100 ms. Returns how many of the replays' first steps
   * missed the room's next tick.
   */
  function pushIntoWall(stepper: ReturnType<typeof cars>, ticks: number): number {
    const room = carAt(0);
    const roomWorld = { all: (kind: unknown) => [wall, room].filter((e) => e.kind === kind), get: (id: number) => [wall, room].find((e) => e.id === id) } as unknown as World;
    const states = [fields.map((f) => room[f])];
    for (let tick = 1; tick <= ticks + 4; tick++) {
      stepper.step(roomWorld, pushing, 1 / 30, tick);
      states.push(fields.map((f) => room[f]));
    }
    const mine = carAt(0);
    const world = predictionOf([{ ...wall }, mine]);
    let missed = 0;
    for (let at = 0; at < ticks; at++) {
      fields.forEach((f, i) => ((mine as Record<string, unknown>)[f] = states[at]![i]));
      world.stateTick = at;
      for (let tick = at + 1; tick <= at + 4; tick++) {
        world.live = tick === at + 4;
        stepper.step(world, pushing, 1 / 30, tick);
        if (tick === at + 1 && fields.some((f, i) => mine[f] !== states[tick]![i])) missed++;
      }
    }
    return missed;
  }

  /** Replays from each tick through the 4 after it, as at about 100 ms, for `seconds` of the room's clock. */
  function predictFor(stepper: ReturnType<typeof cars>, world: ReturnType<typeof predictionOf>, seconds: number): void {
    for (let at = 0; at < seconds * 30; at++) {
      world.stateTick = at;
      for (let tick = at + 1; tick <= at + 4; tick++) {
        world.live = tick === at + 4;
        stepper.step(world, pushing, 1 / 30, tick);
      }
    }
  }

  describe("auto", () => {
    it("restores copies as accurate does while they're affordable", () => {
      expect(pushIntoWall(cars("auto"), 60)).toBe(0);
    });

    it("stops restoring copies of a world over 1 MB, for the rest of the prediction", () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const stepper = cars("auto");
      const walls = Array.from({ length: 2500 }, (_, i) => ({ id: 10 + i, kind: Wall, x: 100 + (i % 50) * 2, y: Math.floor(i / 50) * 2, w: 1, h: 1 }) as unknown as Entity);
      const world = predictionOf([...walls, carAt(0)]);
      expect(stepper.status!(world)).toBeUndefined();
      predictFor(stepper, world, 0.2);
      expect(stepper.contactsIn(world)).toBe("fast");
      expect(stepper.status!(world)).toBe("contacts: fast (auto switched: copy over 1 MB)");
      expect(info).toHaveBeenCalledOnce();
      expect(info.mock.calls[0]![0]).toMatch(/"fast" for this prediction from now on: a copy of its Rapier world takes \d+ KB/);
      info.mockRestore();
    });

    it("stops restoring copies when the prediction's physics takes over 15% of a core for 5 seconds of play", () => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      // Each step takes 2 ms by this clock: 4 steps a tick, 30 ticks a second, 24% of a core.
      const now = vi.spyOn(performance, "now").mockImplementation(() => clock.now);
      clock.stepMs = 2;
      const stepper = cars("auto");
      const world = predictionOf([{ ...wall }, carAt(0)]);
      predictFor(stepper, world, 4.9);
      expect(stepper.contactsIn(world)).toBe("accurate");
      expect(stepper.status!(world)).toBe("contacts: accurate");
      predictFor(stepper, world, 0.2);
      expect(stepper.contactsIn(world)).toBe("fast");
      expect(stepper.status!(world)).toBe("contacts: fast (auto switched: over time budget)");
      expect(info.mock.calls[0]![0]).toMatch(/its physics took 24% of a core/);

      // At 12%, it stays accurate.
      const cheap = cars("auto");
      const other = predictionOf([{ ...wall }, carAt(0)]);
      clock.stepMs = 1;
      predictFor(cheap, other, 10);
      expect(cheap.contactsIn(other)).toBe("accurate");
      clock.stepMs = 0;
      now.mockRestore();
      info.mockRestore();
    });
  });

  it("replays a car pushed against a wall exactly as the room steps it", () => {
    // Without it, Rapier's contact solver starts each replay with impulses from a later tick.
    expect(pushIntoWall(cars("accurate"), 60)).toBe(0);
  });

  it("restores the same copy the same way each time the prediction replays from one tick", () => {
    const stepper = cars("accurate");
    const mine = carAt(2);
    const world = predictionOf([{ ...wall }, mine]);
    const restore = vi.spyOn(RAPIER.World, "restoreSnapshot");
    try {
      for (let tick = 1; tick <= 4; tick++) stepper.step(world, pushing, 1 / 30, tick);
      world.stateTick = 1;
      const start = carAt(mine.x);
      const replay = () => {
        Object.assign(mine, { ...start, id: mine.id });
        for (let tick = 2; tick <= 5; tick++) stepper.step(world, pushing, 1 / 30, tick);
        return fields.map((f) => mine[f]);
      };
      const first = replay();
      expect(restore).toHaveBeenCalledTimes(1);
      expect(replay()).toEqual(first);
      expect(restore).toHaveBeenCalledTimes(2);
    } finally {
      restore.mockRestore();
    }
  });

  it("carries on with its world as it is when no copy was kept for the room's tick", () => {
    const stepper = cars("accurate");
    const world = predictionOf([{ ...wall }, carAt(0)]);
    const restore = vi.spyOn(RAPIER.World, "restoreSnapshot");
    try {
      for (let tick = 1; tick <= 4; tick++) stepper.step(world, pushing, 1 / 30, tick);
      expect(restore).not.toHaveBeenCalled();
      // A state update skipped two ticks: only the tick after the last one's was kept.
      world.stateTick = 3;
      for (let tick = 4; tick <= 7; tick++) stepper.step(world, pushing, 1 / 30, tick);
      expect(restore).not.toHaveBeenCalled();
      world.stateTick = 4;
      stepper.step(world, pushing, 1 / 30, 5);
      expect(restore).toHaveBeenCalledTimes(1);
      // A new generation of the room, from an earlier tick.
      world.stateTick = 1;
      stepper.step(world, pushing, 1 / 30, 2);
      expect(restore).toHaveBeenCalledTimes(1);
    } finally {
      restore.mockRestore();
    }
  });

  it("restores into the entities as they are: new bodies, changed shapes and bodies' userData", () => {
    const Block = entity("block", { x: "f32", y: "f32", h: "f32" });
    const stepper = physics<Drive>({
      gravity: { x: 0, y: 0 },
      contacts: "accurate",
      bodies: [
        body(Block, { type: "fixed", colliders: (b) => RAPIER.ColliderDesc.cuboid(0.5, b.h / 2), shapeKey: (b) => b.h, body: (d, b) => d.setUserData({ block: b.id }) }),
        body(Car, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(2, 1), player: (c) => c.owner }),
      ],
    });
    const block = { id: 1, kind: Block, x: 5, y: 0, h: 20 } as unknown as Entity<typeof Block>;
    const entities: Entity[] = [block, carAt(0)];
    const world = predictionOf(entities);
    for (let tick = 1; tick <= 3; tick++) stepper.step(world, pushing, 1 / 30, tick);
    block.h = 40;
    entities.push({ ...carAt(-10), id: 3, owner: "bob" } as unknown as Entity);
    world.stateTick = 1;
    const restore = vi.spyOn(RAPIER.World, "restoreSnapshot");
    try {
      stepper.step(world, pushing, 1 / 30, 2);
      expect(restore).toHaveBeenCalledTimes(1);
    } finally {
      restore.mockRestore();
    }
    const wall = stepper.bodyOf(world, block)!;
    expect(wall.collider(0).halfExtents()!.y).toBe(20);
    expect(wall.userData).toEqual({ block: 1 });
    expect(stepper.bodyOf(world, 3)).toBeDefined();
    expect(stepper.rapierWorld(world)!.bodies.len()).toBe(3);
  });

  it("predicts a car only off by start-up around its impacts with a wall, at 0 and 100 ms", async () => {
    for (const rttMs of [0, 100]) {
      const stepper = cars("accurate");
      const t = testRoom(track(stepper));
      const alice = await t.connect({ player: "alice", network: { rttMs } });
      const me = alice.predict(stepper, { find: mineCar, sample: () => ({ throttle: 1, steer: 0.1 }) });
      await t.host.tick(260);
      expect(mineCar({ player: "alice", entities: t.live.entities })!.x).toBeGreaterThan(25);
      // Measured 0 at 0 ms and 2, both at the start, at 100 ms, where carrying on warm gets 19 and 166.
      expect(me.mispredictions).toBeLessThanOrEqual(2);
    }
  });

  it("leaves the room's steps as they are", async () => {
    const run = async (contacts: Contacts) => {
      const stepper = cars(contacts);
      const t = testRoom(track(stepper));
      const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
      let n = 0;
      alice.predict(stepper, { find: mineCar, sample: () => ({ throttle: 1, steer: Math.sin(n++ / 10) }) });
      const out: unknown[] = [];
      for (let i = 0; i < 200; i++) {
        await t.host.tick();
        const car = mineCar({ player: "alice", entities: t.live.entities });
        out.push(car && fields.map((f) => car[f]));
      }
      return out;
    };
    expect(await run("accurate")).toEqual(await run("fast"));
  });

  it("frees the character controllers of each world it replaces", async () => {
    const both = physics<Input>({
      gravity: { x: 0, y: -10 },
      contacts: "accurate",
      bodies: [
        body(Box, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Runner, {
          type: "character",
          colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
          player: (r) => r.owner,
          control({ entity: r, move }, input, dt) {
            if (!input) return;
            r.vy = r.vy - 20 * dt;
            r.grounded = move(input.dx * 5 * dt, r.vy * dt);
            if (r.grounded && r.vy < 0) r.vy = 0;
          },
        }),
      ],
    });
    const made = vi.spyOn(RAPIER.World.prototype, "createCharacterController");
    const freed = vi.spyOn(RAPIER.KinematicCharacterController.prototype, "free");
    const restore = vi.spyOn(RAPIER.World, "restoreSnapshot");
    try {
      const t = testRoom(
        defineRoom({
          schema,
          tickRate: 30,
          stepper: both,
          onCreate({ room }) {
            room.entities.create(Wall, { x: 0, y: -0.5, w: 100, h: 1 });
            room.entities.create(Box, { x: 4, y: 0.5 });
          },
          onJoin(conn, { room }) {
            room.entities.create(Runner, { owner: conn.player, x: 0, y: 1 });
          },
        }),
      );
      const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
      alice.predict(both, { find: (r) => [...r.entities.all(Runner)][0], sample: () => ({ dx: 1, jump: false }) });
      await t.host.tick(120);
      expect(restore.mock.calls.length).toBeGreaterThan(100);
      // The room's and the prediction's.
      expect(made.mock.calls.length - freed.mock.calls.length).toBe(2);
    } finally {
      made.mockRestore();
      freed.mockRestore();
      restore.mockRestore();
    }
  });

  it("predicts 3D balls rolling into each other and the walls with few corrections", async () => {
    const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
    const Ground = entity("ground", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
    const robots = P3.physics<Drive>({
      gravity: { x: 0, y: -10, z: 0 },
      contacts: "accurate",
      bodies: [
        P3.body(Ground, { type: "fixed", colliders: (g) => P3.RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2, g.d / 2) }),
        P3.body(Ball, {
          type: "dynamic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.5).setRestitution(0.4),
          player: (b) => b.owner,
          control({ body: b }, input) {
            const t = input?.throttle ?? 0;
            const a = input?.steer ?? 0;
            b.applyImpulse({ x: Math.cos(a) * t * 0.6, y: 0, z: Math.sin(a) * t * 0.6 }, true);
          },
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Ball] }),
        tickRate: 30,
        stepper: robots,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5, w: 40, h: 1, d: 40 });
          room.entities.create(Ground, { x: 8, y: 1, w: 1, h: 2, d: 40 });
          room.entities.create(Ground, { x: -8, y: 1, w: 1, h: 2, d: 40 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Ball, { owner: conn.player, x: conn.player === "alice" ? -3 : 3, y: 0.5, qw: 1 });
        },
      }),
    );
    const mine = (r: { player: string; entities: { all(k: typeof Ball): Iterable<Entity<typeof Ball>> } }) => [...r.entities.all(Ball)].find((b) => b.owner === r.player);
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 60 } });
    let m = 0;
    bob.predict(robots, { find: mine, sample: () => ({ throttle: 1, steer: Math.PI + Math.sin(m++ / 20) }) });
    let n = 0;
    const me = alice.predict(robots, { find: mine, sample: () => ({ throttle: Math.floor(n / 60) % 2, steer: Math.floor(n++ / 120) % 2 ? Math.PI : 0 }) });
    await t.host.tick(1800);
    // Measured 1 in the minute, where carrying on warm gets about 1,100.
    expect(me.mispredictions).toBeLessThan(10);
  }, 60_000);
});

describe("reckoning a dynamic body", () => {
  const Ball = entity("ball", { x: "f32", y: "f32", vx: "f32", vy: "f32" });
  const balls = physics<Input>({
    gravity: { x: 0, y: -10 },
    bodies: [
      body(Ball, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(0.5) }),
      body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
      body(Runner, { type: "character", colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4), player: (r) => r.owner, control() {} }),
    ],
  });
  it("draws a falling ball as the room's will be a tick before the predicted tick, bouncing on the ground", async () => {
    const heights = new Map<number, number>();
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ball, Wall, Runner] }),
        tickRate: 30,
        stepper: balls,
        onCreate({ room }) {
          room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 });
          room.entities.create(Ball, { x: 0, y: 12 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Runner, { owner: conn.player, x: -10, y: 1 });
        },
        onTick({ room }) {
          heights.set(room.tick, [...room.entities.all(Ball)][0]!.y);
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(balls, {
      find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
      sample: () => ({ dx: 0, jump: false }),
    });
    const boxes = me.reckon(Ball, ["y"]);
    const others = alice.client.interpolate(Ball, ["y"]);
    const frames: { tick: number; y: number; interpolated: number }[] = [];
    for (let i = 0; i < 250; i++) {
      await t.host.advance(10);
      const box = [...alice.client.entities.all(Ball)][0];
      if (box && me.tick > 0) frames.push({ tick: me.tick, y: boxes.get(box).y, interpolated: others.get(box).y });
    }
    await t.host.tick(10);
    // While the client's round trip estimate settles after connecting, the prediction's input tick
    // jumps ahead and skips steps; what that costs is eased out within about 20 ticks.
    const falling = frames.filter((f) => heights.get(f.tick - 1)! > 1 && heights.get(f.tick - 1)! < 7);
    expect(falling.length).toBeGreaterThan(20);
    for (const f of falling) {
      // Between the room's ball a tick before the predicted tick and at it, to a centimetre, as
      // render() draws the player.
      expect(f.y).toBeLessThanOrEqual(heights.get(f.tick - 1)! + 0.01);
      expect(f.y).toBeGreaterThanOrEqual(heights.get(f.tick)! - 0.01);
      expect(f.interpolated).toBeGreaterThan(heights.get(f.tick)! + 0.5);
    }
    // At rest on the ground, never drawn sunk into it: drawn between steps, not carried past them.
    expect(Math.min(...frames.map((f) => f.y))).toBeGreaterThan(0.49);
    expect(frames.at(-1)!.y).toBeCloseTo(0.5, 1);
  });
});

describe("resting proxies", () => {
  type Walk = { dx: number };
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
  const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
  const Walker = entity("walker", { owner: "string", x: "f32", y: "f32", z: "f32" });
  const level = (contacts: Contacts) =>
    P3.physics<Walk>({
      gravity: { x: 0, y: -10, z: 0 },
      contacts,
      bodies: [
        P3.body(Ground, { type: "fixed", colliders: (g) => P3.RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2, g.d / 2) }),
        P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4).setFriction(0.6) }),
        P3.body(Ball, {
          type: "dynamic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.5).setDensity(4),
          body: (d) => d.setLinearDamping(0.5),
          player: (b) => b.owner,
          control({ body: b }, input) {
            // An impulse wakes the ball, and it the crate it rests against.
            if (input?.dx) b.applyImpulse({ x: input.dx * 0.3, y: 0, z: 0 }, true);
          },
        }),
        P3.body(Walker, {
          type: "character",
          colliders: () => P3.RAPIER.ColliderDesc.capsule(0.5, 0.4),
          player: (w) => w.owner,
          character: (c) => c.setApplyImpulsesToDynamicBodies(true),
          control({ move }, input, dt) {
            move((input?.dx ?? 0) * 4 * dt, -0.2, 0);
          },
        }),
      ],
    });
  // Crates in the lanes of a ball at z = 0 and a walker at z = 4, and one off to the side.
  const setUp = async (contacts: Contacts, kind: typeof Ball | typeof Walker) => {
    const stepper = level(contacts);
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Crate, Ball, Walker] }),
        tickRate: 30,
        stepper,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5, w: 40, h: 1, d: 40 });
          for (const [x, z] of [[3, 0], [3, 4], [0, 8]] as const) room.entities.create(Crate, { x, y: 0.4, z, qw: 1 });
        },
        onJoin(conn, { room }) {
          if (kind === Ball) room.entities.create(Ball, { owner: conn.player, y: 0.5, qw: 1 });
          else room.entities.create(Walker, { owner: conn.player, y: 0.9, z: 4 });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    let world: World | undefined;
    const watched = Object.create(stepper) as typeof stepper;
    watched.step = (w, inputs, dt, tick) => {
      world = w;
      stepper.step(w, inputs, dt, tick);
    };
    let dx = 0;
    const me = alice.predict(watched, { find: (r) => [...r.entities.all(kind)].find((e) => e.owner === r.player), sample: () => ({ dx }) });
    const crates = [...t.live.entities.all(Crate)];
    const onClient = (i: number) => stepper.bodyOf(world!, crates[i]!.id)!;
    return { t, me, stepper, crates, onClient, go: (v: number) => (dx = v) };
  };

  for (const contacts of ["fast", "accurate"] as const) {
    it(`puts crates the room has at rest to sleep on the client, and wakes one the predicted ball rolls into, with ${contacts} contacts`, async () => {
      const { t, me, stepper, crates, onClient, go } = await setUp(contacts, Ball);
      await t.host.tick(120);
      for (let i = 0; i < crates.length; i++) expect(onClient(i).isSleeping()).toBe(true);
      // The room's crates stay where they were made, and the client's rest within a millimetre.
      expect(onClient(0).translation().y).toBeCloseTo(crates[0]!.y, 3);

      go(1);
      let woke = false;
      for (let i = 0; i < 90 && !woke; i++) {
        await t.host.tick(1);
        woke = !onClient(0).isSleeping() && onClient(0).translation().x > 3.05;
      }
      expect(woke).toBe(true);
      // The crate it hit moved on the client before the room's state showed it moving.
      go(0);
      await t.host.tick(240);
      expect(crates[0]!.x).toBeGreaterThan(3.05);
      for (let i = 0; i < crates.length; i++) expect(onClient(i).isSleeping()).toBe(true);
      // At rest, the ball sleeps too, rather than being woken by a velocity a few ulps off the room's.
      const missed = me.mispredictions;
      await t.host.tick(60);
      expect(me.mispredictions).toBe(missed);
    }, 30_000);
  }

  it("wakes a resting crate on the client when the room moves it, and lets it sleep again", async () => {
    const { t, crates, onClient } = await setUp("fast", Ball);
    await t.host.tick(120);
    expect(onClient(2).isSleeping()).toBe(true);
    crates[2]!.y = 2;
    await t.host.tick(8);
    // Falling on the client too, carried on by its steps from the room's state.
    expect(onClient(2).isSleeping()).toBe(false);
    expect(onClient(2).translation().y).toBeLessThan(2);
    await t.host.tick(150);
    expect(onClient(2).isSleeping()).toBe(true);
    expect(onClient(2).translation().y).toBeCloseTo(crates[2]!.y, 3);
  }, 30_000);

  it("wakes a resting crate a predicted character walks into", async () => {
    const { t, crates, onClient, go } = await setUp("fast", Walker);
    await t.host.tick(120);
    expect(onClient(1).isSleeping()).toBe(true);
    go(1);
    let woke = false;
    for (let i = 0; i < 90 && !woke; i++) {
      await t.host.tick(1);
      woke = !onClient(1).isSleeping() && onClient(1).translation().x > 3.05;
    }
    expect(woke).toBe(true);
    await t.host.tick(30);
    expect(crates[1]!.x).toBeGreaterThan(3.05);
  }, 30_000);
});

/** A 3D body's rotation as four f32 fields, the form a quat field stands in for. */
const FOUR = { qx: "f32", qy: "f32", qz: "f32", qw: "f32" } as const;

describe("3D proxies", () => {
  it.each(["qx, qy, qz, qw", "a quat field"])("carries a tumbling proxy on at its spin, as the room steps it, with %s", async (form) => {
    const quat = form === "a quat field";
    const Top: Kind<any> = entity("top", { x: "f32", y: "f32", z: "f32", ...(quat ? { q: "quat" } : FOUR), vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
    const turn = (e: any) => (quat ? [e.q.x, e.q.y, e.q.z, e.q.w] : [e.qx, e.qy, e.qz, e.qw]);
    const Ghost = entity("ghost", { owner: "string", x: "f32", y: "f32", z: "f32" });
    const stepper = P3.physics<{ dx: number }>({
      gravity: { x: 0, y: 0, z: 0 },
      // Accurate contacts restore the spin from their copy of the world, when they have one.
      contacts: "fast",
      bodies: [
        P3.body(Top, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.5, 0.2, 0.3), rotation: (quat ? "q" : undefined) as never }),
        P3.body(Ghost, {
          type: "kinematic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.2),
          player: (g) => g.owner,
          control({ body: b }, input, dt) {
            const t = b.translation();
            b.setNextKinematicTranslation({ x: t.x + (input?.dx ?? 0) * dt, y: t.y, z: t.z });
          },
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Top, Ghost] }),
        tickRate: 30,
        stepper,
        onCreate({ room }) {
          room.entities.create(Top, { y: 5, ...(quat ? {} : { qw: 1 }), wx: 3, wy: 1, wz: -2, vx: 0.5 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Ghost, { owner: conn.player, x: -10 });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const me = alice.predict(stepper, { find: (r) => [...r.entities.all(Ghost)].find((g) => g.owner === r.player), sample: () => ({ dx: 1 }) });
    const top = [...t.live.entities.all(Top)][0]!;
    // Where the room has it at each tick, and where the prediction had it at its own.
    const room = new Map<number, number[]>();
    const predicted = new Map<number, number[]>();
    for (let i = 0; i < 60; i++) {
      await t.host.tick(1);
      room.set(t.live.tick, turn(top));
      const p = me.get(top.id);
      if (i > 20 && p) predicted.set(me.tick, turn(p));
    }
    let worst = 0;
    let compared = 0;
    for (const [tick, p] of predicted) {
      const r = room.get(tick);
      if (!r) continue;
      compared++;
      worst = Math.max(worst, ...p.map((v, k) => Math.abs(v - r[k]!)));
    }
    expect(compared).toBeGreaterThan(30);
    expect(worst).toBeLessThan(1e-4);
  }, 30_000);
});

describe("touching", () => {
  it("counts a body the predicted body's control pulls, through replays that restore the world", async () => {
    const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
    const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", vx: "f32", vy: "f32", vz: "f32", dragging: "u32" });
    const stepper = P3.physics<{ pull: boolean }>({
      gravity: { x: 0, y: 0, z: 0 },
      contacts: "accurate",
      bodies: [
        P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4) }),
        P3.body(Ball, {
          type: "dynamic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.5),
          player: (b) => b.owner,
          control({ entity: b, bodyOf }, input, dt) {
            const item = input?.pull && b.dragging ? bodyOf(b.dragging) : undefined;
            if (!item) return;
            // A spring toward a point 2 m in front of the ball.
            const p = item.translation();
            item.applyImpulse({ x: (b.x + 2 - p.x) * 20 * dt, y: 0, z: (b.z - p.z) * 20 * dt }, true);
          },
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Crate, Ball] }),
        tickRate: 30,
        stepper,
        onJoin(conn, { room }) {
          const crate = room.entities.create(Crate, { x: 6, qw: 1 });
          room.entities.create(Ball, { owner: conn.player, dragging: crate.id });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const input = { pull: false };
    let world: World | undefined;
    const tapped = Object.create(stepper) as typeof stepper;
    tapped.step = (w, inputs, dt, tick) => {
      world = w;
      stepper.step(w, inputs, dt, tick);
    };
    alice.predict(tapped, { find: (r) => [...r.entities.all(Ball)].find((b) => b.owner === r.player), sample: () => ({ ...input }) });
    await t.host.tick(20);
    const crate = [...t.live.entities.all(Crate)][0]!;
    expect(stepper.touching(world!)).toEqual([]);
    input.pull = true;
    let pulled = 0;
    for (let i = 0; i < 30; i++) {
      await t.host.tick(1);
      if (stepper.touching(world!).includes(crate.id)) pulled++;
    }
    expect(pulled).toBeGreaterThan(25);
    // The room ran the pull too, though every body slept when it began.
    expect(crate.x).toBeLessThan(5);
  }, 30_000);
});

describe("held inputs and pulls", () => {
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" });
  const Ball = entity("ball", { owner: "string", x: "f32", y: "f32", z: "f32", vx: "f32", vy: "f32", vz: "f32", dragging: "u32", pulling: "bool" });
  const Pull = entity("pull", { pull: "bool" });
  /** Whose control ran, and whether on a prediction, each step. */
  const controlled: { owner: string; predicting: boolean }[] = [];
  let predicting = false;
  const stepper = P3.physics<{ pull: boolean }>({
    gravity: { x: 0, y: 0, z: 0 },
    contacts: "accurate",
    bodies: [
      P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4) }),
      P3.body(Ball, {
        type: "dynamic",
        colliders: () => P3.RAPIER.ColliderDesc.ball(0.5),
        player: (b) => b.owner,
        control({ entity: b, body, bodyOf }, input, dt) {
          controlled.push({ owner: b.owner, predicting });
          const item = (b.pulling || input?.pull) && b.dragging ? bodyOf(b.dragging) : undefined;
          if (!item) return;
          // A spring toward a point 2 m in front of the ball.
          const at = body.translation();
          const p = item.translation();
          item.applyImpulse({ x: (at.x + 2 - p.x) * 20 * dt, y: 0, z: (at.z - p.z) * 20 * dt }, true);
        },
      }),
    ],
  });
  const room = (held = true) =>
    testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Crate, Ball], input: Pull, held: held ? ["pull"] : [] }),
        tickRate: 30,
        stepper,
        onJoin(conn, { room }) {
          const z = conn.player === "alice" ? 0 : 10;
          const crate = room.entities.create(Crate, { x: 6, z, qw: 1 });
          room.entities.create(Ball, { owner: conn.player, z, dragging: crate.id });
        },
      }),
    );
  const mine = (r: { player: string; entities: { all(k: typeof Ball): Iterable<Entity<typeof Ball>> } }) => [...r.entities.all(Ball)].find((b) => b.owner === r.player);
  /** The stepper, noting the prediction world each step and marking the steps as predicted. */
  const tap = () => {
    const tapped = Object.create(stepper) as typeof stepper & { world?: World };
    tapped.step = (w, inputs, dt, tick) => {
      tapped.world = w;
      predicting = true;
      try {
        stepper.step(w, inputs, dt, tick);
      } finally {
        predicting = false;
      }
    };
    return tapped;
  };

  it("runs another player's control in a prediction with their held input", async () => {
    const t = room();
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 100 } });
    const tapped = tap();
    alice.predict(tapped, { find: mine, sample: () => ({ pull: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ pull: true }) });
    await t.host.tick(10);
    controlled.length = 0;
    let pulled = 0;
    const crate = [...t.live.entities.all(Crate)].find((c) => c.z === 10)!;
    for (let i = 0; i < 30; i++) {
      await t.host.tick(1);
      if (stepper.touching(tapped.world!).includes(crate.id)) pulled++;
    }
    expect(tapped.world!.held).toEqual(new Set(["bob"]));
    expect(controlled.some((e) => e.predicting && e.owner === "bob")).toBe(true);
    // Bob's pull, held, doesn't bring the crate into Alice's bubble.
    expect(pulled).toBe(0);
    expect(crate.x).toBeLessThan(5);
  }, 30_000);

  it("runs no other player's control in a room that holds no inputs", async () => {
    const t = room(false);
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 100 } });
    const tapped = tap();
    alice.predict(tapped, { find: mine, sample: () => ({ pull: false }) });
    bob.predict(stepper, { find: mine, sample: () => ({ pull: true }) });
    await t.host.tick(10);
    controlled.length = 0;
    await t.host.tick(10);
    expect(tapped.world!.held).toBeUndefined();
    expect(controlled.some((e) => e.predicting && e.owner === "bob")).toBe(false);
    expect(controlled.some((e) => e.predicting && e.owner === "alice")).toBe(true);
  }, 30_000);

  it("draws another player's body ahead of the room's state, where their held input takes it", async () => {
    const Walker = entity("walker", { owner: "string", x: "f32", y: "f32", z: "f32" });
    const Step = entity("step", { dx: "f32" });
    const walking = P3.physics<{ dx: number }>({
      gravity: { x: 0, y: 0, z: 0 },
      bodies: [
        P3.body(Walker, {
          type: "character",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.4),
          player: (w) => w.owner,
          control({ move }, input, dt) {
            move((input?.dx ?? 0) * 3 * dt, 0, 0);
          },
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Walker], input: Step, held: ["dx"] }),
        tickRate: 30,
        stepper: walking,
        onJoin(conn, { room }) {
          room.entities.create(Walker, { owner: conn.player, z: conn.player === "alice" ? 0 : 5 });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 200 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 200 } });
    const find = (r: { player: string; entities: { all(k: typeof Walker): Iterable<Entity<typeof Walker>> } }) => [...r.entities.all(Walker)].find((w) => w.owner === r.player);
    const me = alice.predict(walking, { find, sample: () => ({ dx: 0 }) });
    bob.predict(walking, { find, sample: () => ({ dx: 1 }) });
    const drawn = me.reckon(Walker, ["x"]);
    await t.host.tick(30);
    const theirs = [...alice.client.entities.all(Walker)].find((w) => w.owner === "bob")!;
    const live = [...t.live.entities.all(Walker)].find((w) => w.owner === "bob")!;
    // Drawn on Alice's timeline, ahead of the room, where the room has it at most a few frames later.
    expect(drawn.get(theirs).x).toBeGreaterThan(theirs.x + 0.3);
    expect(drawn.get(theirs).x).toBeGreaterThan(live.x);
  }, 30_000);

  it("runs control for a dynamic body with no player in a prediction", async () => {
    const Puck = entity("puck", { x: "f32", y: "f32", z: "f32", vx: "f32", vy: "f32", vz: "f32" });
    let ran = 0;
    const pucks = P3.physics<{ pull: boolean }>({
      gravity: { x: 0, y: 0, z: 0 },
      bodies: [
        P3.body(Puck, {
          type: "dynamic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.5),
          control({ body }) {
            if (predicting) ran++;
            body.applyImpulse({ x: 0.01, y: 0, z: 0 }, true);
          },
        }),
        P3.body(Ball, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.ball(0.5), player: (b) => b.owner }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Puck, Ball] }),
        tickRate: 30,
        stepper: pucks,
        onCreate({ room }) {
          room.entities.create(Puck, { z: 5 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Ball, { owner: conn.player });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const tapped = Object.create(pucks) as typeof pucks;
    tapped.step = (w, inputs, dt, tick) => {
      predicting = true;
      try {
        pucks.step(w, inputs, dt, tick);
      } finally {
        predicting = false;
      }
    };
    alice.predict(tapped, { find: mine, sample: () => ({ pull: false }) });
    await t.host.tick(20);
    expect(ran).toBeGreaterThan(20);
  }, 30_000);

  it("counts what a root's control pulls as touched", async () => {
    const t = room();
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const input = { pull: false };
    const tapped = tap();
    alice.predict(tapped, { find: mine, sample: () => ({ ...input }) });
    await t.host.tick(20);
    const crate = [...t.live.entities.all(Crate)][0]!;
    expect(stepper.touching(tapped.world!)).toEqual([]);
    input.pull = true;
    let pulled = 0;
    for (let i = 0; i < 30; i++) {
      await t.host.tick(1);
      if (stepper.touching(tapped.world!).includes(crate.id)) pulled++;
    }
    expect(pulled).toBeGreaterThan(25);
    expect(crate.x).toBeLessThan(5);
  }, 30_000);

  it("runs control by entity ID, though the client made the bodies in another order", async () => {
    const t = room();
    const bob = await t.connect({ player: "bob", network: { rttMs: 100 } });
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    bob.predict(stepper, { find: mine, sample: () => ({ pull: true }) });
    let both = false;
    let world: World | undefined;
    const order: number[] = [];
    const tapped = Object.create(stepper) as typeof stepper;
    tapped.step = (w, inputs, dt, tick) => {
      world = w;
      predicting = true;
      controlled.length = 0;
      try {
        stepper.step(w, inputs, dt, tick);
      } finally {
        predicting = false;
      }
      if (both) order.splice(0, order.length, ...controlled.map((e) => (e.owner === "alice" ? aliceId : bobId)));
    };
    const balls = () => [...t.live.entities.all(Ball)];
    const aliceId = balls().find((b) => b.owner === "alice")!.id;
    const bobId = balls().find((b) => b.owner === "bob")!.id;
    expect(bobId).toBeLessThan(aliceId);
    // Bob's ball, a proxy and then a root, is made again after Alice's.
    alice.predict(tapped, { find: (r) => [...r.entities.all(Ball)].sort((x) => (x.owner === r.player ? -1 : 1)).slice(0, both ? 2 : 1), sample: () => ({ pull: true }) });
    await t.host.tick(10);
    both = true;
    await t.host.tick(10);
    expect(world!.roots).toEqual([aliceId, bobId]);
    expect(order).toEqual([bobId, aliceId]);
  }, 30_000);

  it("pulls from a body asleep on the room, waking what it pulls", async () => {
    const t = room();
    await t.connect({ player: "alice" });
    await t.host.tick(150);
    const ball = [...t.live.entities.all(Ball)][0]!;
    const crate = [...t.live.entities.all(Crate)][0]!;
    expect(stepper.bodyOf(t.live.entities as never, ball)!.isSleeping()).toBe(true);
    expect(stepper.bodyOf(t.live.entities as never, crate)!.isSleeping()).toBe(true);
    ball.pulling = true;
    await t.host.tick(20);
    expect(crate.x).toBeLessThan(5);
  }, 30_000);

  it("adds a force for one step only", async () => {
    const Pusher = entity("pusher", { x: "f32", y: "f32", z: "f32", target: "u32", pushing: "bool" });
    const forced = P3.physics<{ push: boolean }>({
      gravity: { x: 0, y: 0, z: 0 },
      bodies: [
        P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5) }),
        P3.body(Pusher, {
          type: "kinematic",
          colliders: () => P3.RAPIER.ColliderDesc.ball(0.1).setSensor(true),
          control({ entity: p, bodyOf }) {
            if (p.pushing) bodyOf(p.target)?.addForce({ x: 30, y: 0, z: 0 }, true);
          },
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Crate, Pusher] }),
        tickRate: 30,
        stepper: forced,
        onCreate({ room }) {
          const crate = room.entities.create(Crate, { x: 0, z: 5, qw: 1 });
          room.entities.create(Pusher, { z: -5, target: crate.id });
        },
      }),
    );
    await t.wake();
    await t.host.tick(2);
    const pusher = [...t.live.entities.all(Pusher)][0]!;
    const crate = [...t.live.entities.all(Crate)][0]!;
    const mass = forced.bodyOf(t.live.entities as never, crate)!.mass();
    pusher.pushing = true;
    await t.host.tick(1);
    pusher.pushing = false;
    await t.host.tick(10);
    // One step's force: v = F / m * dt, not the force carried on every step since.
    expect(crate.vx).toBeCloseTo((30 / mass) * (1 / 30), 4);
  }, 30_000);

  it("adds a force from onTick for the next step only", async () => {
    const forced = P3.physics({ gravity: { x: 0, y: 0, z: 0 }, bodies: [P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5) })] });
    let push = false;
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Crate] }),
        tickRate: 30,
        stepper: forced,
        onCreate({ room }) {
          room.entities.create(Crate, { qw: 1 });
        },
        onTick({ room }) {
          if (push) forced.bodyOf(room.entities as never, [...room.entities.all(Crate)][0]!)!.addForce({ x: 30, y: 0, z: 0 }, true);
        },
      }),
    );
    await t.wake();
    await t.host.tick(2);
    const crate = [...t.live.entities.all(Crate)][0]!;
    const mass = forced.bodyOf(t.live.entities as never, crate)!.mass();
    push = true;
    await t.host.tick(1);
    push = false;
    await t.host.tick(10);
    expect(crate.vx).toBeCloseTo((30 / mass) * (1 / 30), 4);
  }, 30_000);

  for (const contacts of ["accurate", "fast"] as const) {
    it(`predicts a root's force from control without mispredicting, with ${contacts} contacts`, async () => {
      const Rocket = entity("rocket", { owner: "string", x: "f32", y: "f32", z: "f32", vx: "f32", vy: "f32", vz: "f32", thrust: "f32" });
      const rockets = P3.physics<{ thrust: number }>({
        gravity: { x: 0, y: 0, z: 0 },
        contacts,
        bodies: [
          P3.body(Rocket, {
            type: "dynamic",
            colliders: () => P3.RAPIER.ColliderDesc.ball(0.5),
            player: (r) => r.owner,
            control({ entity: r, body }, input) {
              if (input) r.thrust = input.thrust;
              body.addForce({ x: r.thrust, y: 0, z: 0 }, true);
            },
          }),
        ],
      });
      const t = testRoom(
        defineRoom({
          schema: defineSchema({ entities: [Rocket] }),
          tickRate: 30,
          stepper: rockets,
          onJoin(conn, { room }) {
            room.entities.create(Rocket, { owner: conn.player });
          },
        }),
      );
      const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
      let n = 0;
      const me = alice.predict(rockets, { find: (r) => [...r.entities.all(Rocket)].find((x) => x.owner === r.player), sample: () => ({ thrust: Math.floor(n++ / 20) % 2 ? 0 : 2 }) });
      await t.host.tick(10);
      const before = me.mispredictions;
      await t.host.tick(90);
      expect(me.mispredictions - before).toBe(0);
    }, 30_000);
  }

  it("lists as pulled only bodies nothing but the roots pulled", async () => {
    const t = room();
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const bob = await t.connect({ player: "bob", network: { rttMs: 100 } });
    const tapped = tap();
    alice.predict(tapped, { find: mine, sample: () => ({ pull: true }) });
    bob.predict(stepper, { find: mine, sample: () => ({ pull: true }) });
    await t.host.tick(5);
    const crate = [...t.live.entities.all(Crate)].find((c) => c.z === 0)!;
    let listed = 0;
    for (let i = 0; i < 5; i++) {
      await t.host.tick(1);
      if (stepper.pulled(tapped.world!).includes(crate.id)) listed++;
    }
    expect(listed).toBeGreaterThan(0);
    // Bob's ball pulls Alice's crate too: its step no longer follows from Alice's roots alone.
    [...t.live.entities.all(Ball)].find((b) => b.owner === "bob")!.dragging = crate.id;
    await t.host.tick(5);
    listed = 0;
    for (let i = 0; i < 10; i++) {
      await t.host.tick(1);
      if (stepper.pulled(tapped.world!).includes(crate.id)) listed++;
    }
    expect(listed).toBe(0);
  }, 30_000);

  for (const held of [false, true]) {
    it(`${held ? "doesn't warn" : "warns once"} when a root's control pulls another body tick after tick${held ? " in a room that holds inputs" : ", not for a kick"}`, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const Pulling = entity("pulling", { pull: "bool", kick: "bool" });
        const pulling = P3.physics<{ pull: boolean; kick: boolean }>({
          gravity: { x: 0, y: 0, z: 0 },
          bodies: [
            P3.body(Crate, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4) }),
            P3.body(Ball, {
              type: "dynamic",
              colliders: () => P3.RAPIER.ColliderDesc.ball(0.5),
              player: (b) => b.owner,
              control({ entity: b, bodyOf }, input) {
                const item = bodyOf(b.dragging);
                if (input?.kick || input?.pull) item?.applyImpulse({ x: -0.01, y: 0, z: 0 }, true);
              },
            }),
          ],
        });
        const t = testRoom(
          defineRoom({
            schema: defineSchema({ entities: [Crate, Ball], input: Pulling, held: held ? ["pull"] : [] }),
            tickRate: 30,
            stepper: pulling,
            onJoin(conn, { room }) {
              const crate = room.entities.create(Crate, { x: 6, qw: 1 });
              room.entities.create(Ball, { owner: conn.player, dragging: crate.id });
            },
          }),
        );
        const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
        let n = 0;
        alice.predict(pulling, { find: mine, sample: () => ({ kick: n % 10 === 0, pull: n++ >= 60 }) });
        await t.host.tick(55);
        expect(warn).not.toHaveBeenCalled();
        await t.host.tick(40);
        expect(warn).toHaveBeenCalledTimes(held ? 0 : 1);
        if (!held) expect(String(warn.mock.calls[0]![0])).toMatch(/defineSchema's held/);
      } finally {
        warn.mockRestore();
      }
    }, 30_000);
  }

  it("checks with checkDeterminism the bodies only the roots pulled, in 2D", async () => {
    const Sled = entity("sled", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32" });
    const Horse = entity("horse", { owner: "string", x: "f32", y: "f32", vx: "f32", vy: "f32", sled: "u32", pulling: "bool" });
    const make = (noise: boolean) =>
      physics<{ pull: boolean }>({
        gravity: { x: 0, y: 0 },
        bodies: [
          body(Sled, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
          body(Horse, {
            type: "dynamic",
            colliders: () => RAPIER.ColliderDesc.ball(0.5),
            player: (h) => h.owner,
            control({ entity: h, body: b, bodyOf }, input, dt) {
              if (input) h.pulling = input.pull;
              b.applyImpulse({ x: 0, y: 0.1 }, true);
              const sled = h.pulling ? bodyOf(h.sled) : undefined;
              if (!sled) return;
              const at = b.translation();
              const p = sled.translation();
              const k = noise ? 20 + Math.random() : 20;
              sled.applyImpulse({ x: (at.x - p.x) * k * dt, y: (at.y - 3 - p.y) * k * dt }, true);
            },
          }),
        ],
      });
    const def = (s: ReturnType<typeof make>) =>
      defineRoom({
        schema: defineSchema({ entities: [Sled, Horse] }),
        tickRate: 30,
        stepper: s,
        onJoin(conn, { room }) {
          const sled = room.entities.create(Sled, { x: 4 });
          room.entities.create(Horse, { owner: conn.player, sled: sled.id });
        },
      });
    const horse = (r: { player: string; entities: { all(k: typeof Horse): Iterable<Entity<typeof Horse>> } }) => [...r.entities.all(Horse)].find((h) => h.owner === r.player);
    const steady = make(false);
    const t = testRoom(def(steady));
    const alice = await t.connect({ player: "alice" });
    await t.checkDeterminism({ clients: [alice], find: horse, input: () => ({ pull: true }), ticks: 40 });
    const sled = [...t.live.entities.all(Sled)][0]!;
    expect(sled.y).toBeGreaterThan(0.5);
    const noisy = testRoom(def(make(true)));
    const bob = await noisy.connect({ player: "bob" });
    await expect(noisy.checkDeterminism({ clients: [bob], find: horse, input: () => ({ pull: true }), ticks: 40 })).rejects.toThrow(/sled/);
  }, 30_000);
});

describe("attachment", () => {
  type Grab = { dx: number; grab: boolean };
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32", w: "f32", h: "f32", d: "f32" });
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32", vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32", holder: "u32" });
  const Walker = entity("walker", { owner: "string", x: "f32", y: "f32", z: "f32" });
  const setUp = async (contacts: Contacts) => {
    const physicsStepper = P3.physics<Grab>({
      gravity: { x: 0, y: -10, z: 0 },
      contacts,
      bodies: [
        P3.body(Ground, { type: "fixed", colliders: (g) => P3.RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2, g.d / 2) }),
        P3.body(Crate, {
          type: "dynamic",
          colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4),
          attach: (c) => (c.holder ? { to: c.holder, offset: [0, 1.5, 0] } : undefined),
        }),
        P3.body(Walker, {
          type: "character",
          colliders: () => P3.RAPIER.ColliderDesc.capsule(0.5, 0.4),
          player: (w) => w.owner,
          control({ move }, input, dt) {
            move((input?.dx ?? 0) * 4 * dt, -0.2, 0);
          },
        }),
      ],
    });
    // The game's grab, run by the room and the prediction alike: the attachment is game state.
    let world: World | undefined;
    const stepper = Object.create(physicsStepper) as typeof physicsStepper;
    stepper.step = (w, inputs, dt, tick) => {
      world = w;
      for (const [player, input] of inputs) {
        const me = [...w.all(Walker)].find((e) => e.owner === player)!;
        const crate = [...w.all(Crate)][0]!;
        if (input.grab && !crate.holder && Math.abs(crate.x - me.x) < 1.5) crate.holder = me.id;
        else if (!input.grab && crate.holder === me.id) crate.holder = 0;
      }
      physicsStepper.step(w, inputs, dt, tick);
    };
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Crate, Walker] }),
        tickRate: 30,
        stepper,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5, w: 60, h: 1, d: 60 });
          room.entities.create(Crate, { x: 2, y: 0.4, qw: 1 });
        },
        onJoin(conn, { room }) {
          room.entities.create(Walker, { owner: conn.player, y: 0.9 });
        },
      }),
    );
    const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
    const input: Grab = { dx: 0, grab: false };
    const me = alice.predict(stepper, { find: (r) => [...r.entities.all(Walker)].find((e) => e.owner === r.player), sample: () => ({ ...input }) });
    const crate = [...t.live.entities.all(Crate)][0]!;
    return { t, me, crate, input, physicsStepper, world: () => world! };
  };

  for (const contacts of ["fast", "accurate"] as const) {
    it(`predicts a held crate exactly, from its grab through its release, with ${contacts} contacts`, async () => {
      const { t, me, crate, input } = await setUp(contacts);
      await t.host.tick(30);
      // Where the room has the crate at each tick, and where the prediction had it.
      const room = new Map<number, number[]>();
      const predicted = new Map<number, number[]>();
      const record = () => {
        // Up to its landing, whose contacts can mispredict with fast contacts as any can.
        if (crate.y > 0.6) room.set(t.live.tick, [crate.x, crate.y, crate.z]);
        const p = me.get(crate.id) as Entity<typeof Crate> | undefined;
        if (p) predicted.set(me.tick, [p.x, p.y, p.z]);
      };
      // Grabbed in reach, before the walker bumps into it, which would mispredict by its contact.
      input.dx = 1;
      input.grab = true;
      for (let i = 0; i < 80; i++) await t.host.tick(1), record();
      expect(crate.holder).not.toBe(0);
      const walker = t.live.entities.get(crate.holder) as unknown as Entity<typeof Walker>;
      expect(crate.x).toBe(walker.x);
      expect(crate.y).toBeCloseTo(walker.y + 1.5, 5);
      // Let go as the walker stops, so it flies on clear of it.
      input.grab = false;
      input.dx = 0;
      for (let i = 0; i < 60; i++) await t.host.tick(1), record();
      expect(crate.holder).toBe(0);
      // Let go moving, it flew on ahead of where it was dropped and landed.
      expect(crate.x).toBeGreaterThan(walker.x - 1);
      expect(crate.y).toBeCloseTo(0.4, 1);
      expect(room.size).toBeGreaterThan(70);
      let worst = 0;
      for (const [tick, p] of predicted) {
        const r = room.get(tick);
        if (r) worst = Math.max(worst, Math.hypot(...p.map((v, i) => v - r[i]!)));
      }
      expect(worst).toBe(0);
      expect(me.mispredictions).toBe(0);
    }, 30_000);
  }

  it("says a held crate and a crate the predicted character walks into touch it", async () => {
    const { t, crate, input, physicsStepper, world } = await setUp("fast");
    await t.host.tick(30);
    input.dx = 1;
    let touched = false;
    for (let i = 0; i < 30 && !touched; i++) {
      await t.host.tick(1);
      touched = physicsStepper.touching(world()).includes(crate.id);
    }
    expect(touched).toBe(true);
    input.dx = 0;
    input.grab = true;
    await t.host.tick(20);
    expect(physicsStepper.touching(world())).toEqual([crate.id]);
  }, 30_000);
});

describe("several roots", () => {
  // Each player flies two drones with one input, and the second carries a lamp.
  const Drone = entity("drone", { owner: "string", x: "f32", y: "f32", vx: "f32", vy: "f32" });
  const Lamp = entity("lamp", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32", on: "u32" });
  const Crate = entity("crate", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32" });
  const drones = physics<{ dx: number }>({
    gravity: { x: 0, y: 0 },
    bodies: [
      body(Drone, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.ball(0.3),
        player: (d) => d.owner,
        control({ body: b }, input) {
          if (input) b.setLinvel({ x: input.dx * 3, y: 0 }, true);
        },
      }),
      body(Lamp, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.cuboid(0.1, 0.1),
        attach: (l) => (l.on ? { to: l.on, offset: [0, -0.5] } : undefined),
      }),
      body(Crate, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.4, 0.4) }),
    ],
  });
  const def = defineRoom({
    schema: defineSchema({ entities: [Drone, Lamp, Crate] }),
    tickRate: 30,
    stepper: drones,
    onCreate({ room }) {
      room.entities.create(Crate, { x: 3, y: 2 });
    },
    onJoin(conn, { room }) {
      // Each player's drones fly a lane of their own.
      const y = [...room.entities.all(Drone)].length * 4;
      room.entities.create(Drone, { owner: conn.player, y });
      const second = room.entities.create(Drone, { owner: conn.player, y: y + 2 });
      room.entities.create(Lamp, { y: y + 1.5, on: second.id });
    },
  });
  const flown = (r: { entities: { all(k: typeof Drone): Iterable<Entity<typeof Drone>> }; player: string }) =>
    [...r.entities.all(Drone)].filter((d) => d.owner === r.player).sort((a, b) => a.id - b.id);
  const tapped = () => {
    const worlds: World[] = [];
    const s = Object.create(drones) as typeof drones;
    s.step = (w, inputs, dt, tick) => {
      if (!worlds.includes(w)) worlds.push(w);
      drones.step(w, inputs, dt, tick);
    };
    return { s, worlds };
  };

  it("predicts every root's control, and the body attached to one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = testRoom(def);
      const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
      const { s, worlds } = tapped();
      const p = alice.predict(s, { find: flown, sample: () => ({ dx: 1 }) });
      const missed: number[] = [];
      p.addEventListener("mispredict", (e) => missed.push(e.detail.tick));
      await t.host.tick(30);
      const [, second] = flown(alice.client);
      const lamp = [...t.live.entities.all(Lamp)][0]!;
      const drawn = p.roots[1] as unknown as { x: number };
      // Ahead of the room by the inputs it hasn't acknowledged, so its control ran here.
      expect(drawn.x).toBeGreaterThan(second!.x + 0.2);
      // The first input's start, which a lone root mispredicts as well, and nothing after it.
      expect(missed.filter((tick) => tick > 10)).toEqual([]);
      expect(drones.attached(worlds[0]!)).toEqual([lamp.id]);
      expect(drones.touching(worlds[0]!)).toContain(lamp.id);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it("warns once when a body the local player's input drives isn't a root", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = testRoom(def);
      const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
      await t.connect({ player: "bob" });
      const p = alice.predict(drones, { find: (r) => flown(r)[0], sample: () => ({ dx: 1 }) });
      await t.host.tick(30);
      expect(p.mispredictions).toBeGreaterThan(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/drone \d+ is driven by this player's input but isn't predicted/);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  it("passes checkDeterminism with its roots and the body attached to one", async () => {
    const t = testRoom(def);
    const alice = await t.connect({ player: "alice" });
    const bob = await t.connect({ player: "bob" });
    await t.checkDeterminism({ clients: [alice, bob], find: flown, input: (tick, player) => ({ dx: player === "alice" ? (tick < 40 ? 1 : -1) : 0.5 }), ticks: 80 });
  }, 30_000);

  it("says which members touch another player's body, which the client doesn't predict", async () => {
    const t = testRoom({
      ...def,
      onCreate({ room }: { room: any }) {
        // One against where bob's first drone will be, and one alone.
        room.entities.create(Crate, { x: 0.68, y: 8 });
        room.entities.create(Crate, { x: 3, y: -3 });
      },
    } as typeof def);
    const alice = await t.connect({ player: "alice" });
    await t.connect({ player: "bob" });
    const { s, worlds } = tapped();
    alice.predict(s, { find: flown, sample: () => ({ dx: 0 }) });
    const [against, alone] = [...t.live.entities.all(Crate)].sort((a, b) => a.id - b.id);
    const seen = new Set<number>();
    for (let i = 0; i < 10; i++) {
      await t.host.tick(1);
      if (worlds[0]) for (const id of drones.disturbed(worlds[0], new Set([against!.id, alone!.id]))) seen.add(id);
    }
    expect([...seen]).toEqual([against!.id]);
  }, 30_000);
});

describe("attached bodies", () => {
  const Ground = entity("ground", { x: "f32", y: "f32", w: "f32", h: "f32" });
  // Scripted: it turns and slides by its control, at `speed` radians and metres a second.
  const Table = entity("table", { x: "f32", y: "f32", angle: "angle", speed: "f32" });
  const Lamp = entity("lamp", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32", on: "u32", dx: "f32", dy: "f32" });
  const lamps = physics({
    gravity: { x: 0, y: -10 },
    bodies: [
      body(Ground, { type: "fixed", colliders: (g) => RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2) }),
      body(Table, {
        type: "kinematic",
        colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.1),
        control({ entity: t, body: b, tick }, _input, dt) {
          b.setNextKinematicTranslation({ x: t.x + t.speed * dt, y: t.y });
          b.setNextKinematicRotation(t.speed * tick * dt);
        },
      }),
      body(Lamp, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.cuboid(0.1, 0.1),
        attach: (l) => (l.on ? { to: l.on, offset: [l.dx, l.dy] } : undefined),
      }),
    ],
  });
  const room = (setUp: (r: { entities: any }) => void) =>
    testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Table, Lamp] }),
        tickRate: 30,
        stepper: lamps,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5, w: 40, h: 1 });
          setUp(room);
        },
      }),
    );
  const all = (t: { live: { entities: { all(k: any): Iterable<any> } } }, kind: any) => [...t.live.entities.all(kind)];

  it("turns the offset with its parent's rotation, and the body with it", async () => {
    const t = room((r) => {
      const table = r.entities.create(Table, { y: 2, speed: 1 });
      r.entities.create(Lamp, { on: table.id, dx: 1, dy: 0 });
    });
    await t.wake();
    await t.host.tick(20);
    const [table] = all(t, Table);
    const [lamp] = all(t, Lamp);
    expect(table.angle).not.toBe(0);
    expect(lamp.x).toBeCloseTo(table.x + Math.cos(table.angle), 5);
    expect(lamp.y).toBeCloseTo(table.y + Math.sin(table.angle), 5);
    expect(lamp.angle).toBe(table.angle);
    // Its velocity is the parent's move, not its own swing round it.
    expect(lamp.vx).toBeCloseTo(1, 4);
    expect(lamp.vy).toBe(0);
  });

  it("follows a chain of parents, and leaves a loop where it is", async () => {
    const t = room((r) => {
      const table = r.entities.create(Table, { y: 2, speed: 2 });
      const a = r.entities.create(Lamp, { y: 3, on: table.id, dx: 0, dy: 0.5 });
      r.entities.create(Lamp, { y: 4, on: a.id, dx: 0, dy: 0.5 });
      const c = r.entities.create(Lamp, { x: 5, y: 3 });
      const d = r.entities.create(Lamp, { x: 6, y: 3, on: c.id, dx: 1, dy: 0 });
      c.on = d.id;
    });
    await t.wake();
    await t.host.tick(10);
    const [table] = all(t, Table);
    const [a, b, c, d] = all(t, Lamp);
    expect(a.x).toBeCloseTo(table.x - 0.5 * Math.sin(table.angle), 5);
    expect(b.x).toBeCloseTo(a.x - 0.5 * Math.sin(a.angle), 5);
    expect(b.y).toBeCloseTo(a.y + 0.5 * Math.cos(a.angle), 5);
    expect([c.x, c.y, d.x, d.y]).toEqual([5, 3, 6, 3]);
  });

  it("lets go when its parent is deleted, flying on at its last velocity, and collides again", async () => {
    const t = room((r) => {
      const table = r.entities.create(Table, { y: 2, speed: 3 });
      r.entities.create(Lamp, { y: 3, on: table.id, dx: 0, dy: 0 });
    });
    await t.wake();
    // Only sliding, as the table hasn't turned much yet.
    await t.host.tick(3);
    const [table] = all(t, Table);
    const [lamp] = all(t, Lamp);
    const x = lamp.x;
    t.live.entities.delete(table);
    await t.host.tick(1);
    expect(lamp.x).toBeGreaterThan(x);
    expect(lamp.vx).toBeCloseTo(3, 1);
    await t.host.tick(60);
    // Landed on the ground rather than falling through it.
    expect(lamp.y).toBeCloseTo(0.1, 1);
  });

  it("sleeps with a parent at rest", async () => {
    const t = room((r) => {
      const table = r.entities.create(Table, { y: 2, speed: 0 });
      r.entities.create(Lamp, { y: 3, on: table.id, dx: 0.3, dy: 0.2 });
    });
    await t.wake();
    await t.host.tick(90);
    const world = lamps.rapierWorld(t.live.entities)!;
    const [lamp] = all(t, Lamp);
    const at = { x: lamp.x, y: lamp.y };
    const step = vi.spyOn(world, "step");
    await t.host.tick(10);
    expect(step).not.toHaveBeenCalled();
    expect({ x: lamp.x, y: lamp.y }).toEqual(at);
  });

  it("poses a body that room code attaches while every body sleeps", async () => {
    const t = room((r) => {
      r.entities.create(Table, { x: 5, y: 2, speed: 0 });
      r.entities.create(Lamp, { y: 0.1 });
    });
    await t.wake();
    await t.host.tick(120);
    const [table] = all(t, Table);
    const [lamp] = all(t, Lamp);
    Object.assign(lamp, { on: table.id, dx: 0, dy: 1 });
    await t.host.tick(2);
    expect([lamp.x, lamp.y]).toEqual([table.x, Math.fround(table.y + 1)]);
  });

  it("keeps an attached body's colliders off when its shape changes", async () => {
    const Ball = entity("ball", { x: "f32", y: "f32", angle: "angle", vx: "f32", vy: "f32", spin: "f32", on: "u32", r: "f32" });
    const balls = physics({
      gravity: { x: 0, y: -10 },
      bodies: [
        body(Ground, { type: "fixed", colliders: (g) => RAPIER.ColliderDesc.cuboid(g.w / 2, g.h / 2) }),
        body(Table, { type: "kinematic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.1) }),
        body(Ball, {
          type: "dynamic",
          colliders: (b) => RAPIER.ColliderDesc.ball(b.r),
          shapeKey: (b) => b.r,
          attach: (b) => (b.on ? { to: b.on, offset: [0, 1] } : undefined),
        }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Table, Ball] }),
        tickRate: 30,
        stepper: balls,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5, w: 40, h: 1 });
          const table = room.entities.create(Table, { y: 2 });
          room.entities.create(Ball, { y: 3, r: 0.2, on: table.id });
        },
      }),
    );
    await t.wake();
    await t.host.tick(5);
    const [ball] = all(t, Ball);
    ball.r = 0.4;
    await t.host.tick(1);
    const b = balls.bodyOf(t.live.entities, ball)!;
    expect(b.collider(0).isEnabled()).toBe(false);
  });

  it("refuses attach on a body that isn't dynamic", () => {
    expect(() => physics({ gravity: { x: 0, y: 0 }, bodies: [body(Table, { type: "kinematic", colliders: () => RAPIER.ColliderDesc.ball(1), attach: () => undefined })] })).toThrow(
      /attach is for dynamic bodies/,
    );
  });

  it("stays attached across hibernation", async () => {
    const t = room((r) => {
      const table = r.entities.create(Table, { y: 2, speed: 1 });
      r.entities.create(Lamp, { y: 3, on: table.id, dx: 0, dy: 1 });
    });
    await t.wake();
    await t.host.tick(10);
    await t.hibernate();
    await t.wake();
    await t.host.tick(10);
    const [table] = all(t, Table);
    const [lamp] = all(t, Lamp);
    expect(lamp.x).toBeCloseTo(table.x - Math.sin(table.angle), 5);
    expect(lamp.y).toBeCloseTo(table.y + Math.cos(table.angle), 5);
  });
});

describe("slow characters", () => {
  it("lets a character fall however slowly it moves", async () => {
    const Floater = entity("floater", { x: "f32", y: "f32" });
    const floaters = physics({
      gravity: { x: 0, y: 0 },
      bodies: [body(Floater, { type: "character", colliders: () => RAPIER.ColliderDesc.ball(0.5), control: ({ move }) => void move(0, -1e-4) })],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Floater] }),
        tickRate: 30,
        stepper: floaters,
        onCreate: ({ room: r }) => void r.entities.create(Floater, { y: 5 }),
      }),
    );
    await room.wake();
    await room.host.tick(100);
    expect([...room.live.entities.all(Floater)][0]!.y).toBeCloseTo(5 - 0.01, 4);
  });

  it("keeps a running capsule moving where the controller moves it only by its nudge", async () => {
    // At this pose on flat ground the controller moves the capsule just off the ground for one
    // tick; dropped as standing still, the character would stay there for good.
    const Capsule = entity("capsule", { x: "f32", y: "f32" });
    const capsules = physics({
      gravity: { x: 0, y: 0 },
      bodies: [
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Capsule, {
          type: "character",
          colliders: () => RAPIER.ColliderDesc.capsule(0.125, 0.375),
          character: (c) => c.setUp({ x: 0, y: -1 }),
          control: ({ move }) => void move(0.25, 0.0625),
        }),
      ],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Wall, Capsule] }),
        tickRate: 30,
        stepper: capsules,
        onCreate({ room: r }) {
          r.entities.create(Wall, { x: 15, y: 14.375, w: 30, h: 1.25 });
          r.entities.create(Capsule, { x: 18.249591827392578, y: 13.244877815246582 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(5);
    expect([...room.live.entities.all(Capsule)][0]!.x).toBeGreaterThan(19);
  });

  it("lets a character fall down a wall it runs into", async () => {
    const Capsule = entity("capsule", { x: "f32", y: "f32" });
    const capsules = physics({
      gravity: { x: 0, y: 0 },
      bodies: [
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Capsule, {
          type: "character",
          colliders: () => RAPIER.ColliderDesc.capsule(0.125, 0.375),
          character: (c) => c.setUp({ x: 0, y: -1 }),
          control: ({ move }) => void move(0.04, 0.3),
        }),
      ],
    });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Wall, Capsule] }),
        tickRate: 30,
        stepper: capsules,
        onCreate({ room: r }) {
          r.entities.create(Wall, { x: 30.625, y: 7.5, w: 1.25, h: 15 });
          r.entities.create(Capsule, { x: 29.5, y: 5 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(10);
    const c = [...room.live.entities.all(Capsule)][0]!;
    expect(c.x).toBeCloseTo(30 - 0.375 - 0.01, 2);
    expect(c.y).toBeCloseTo(5 + 10 * 0.3, 2);
  });
});

describe("ownership intents", () => {
  const Ship = entity("ship", { x: "f32", y: "f32", vx: "f32", vy: "f32", thrust: "f32" }, { writable: ["thrust"] });
  const ships = physics({
    gravity: { x: 0, y: 0 },
    bodies: [
      body(Ship, {
        type: "dynamic",
        colliders: () => RAPIER.ColliderDesc.ball(1),
        control({ entity, body }, _input, dt) {
          body.applyImpulse({ x: Math.max(-1, Math.min(1, entity.thrust)) * 10 * dt, y: 0 }, true);
        },
      }),
    ],
  });

  it("drives a body from a writable field its owner sets", async () => {
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ship] }),
        tickRate: 30,
        stepper: ships,
        onJoin(conn, { room }) {
          room.entities.create(Ship, {}, { owner: conn.player });
        },
      }),
    );
    const alice = await t.connect({ player: "alice" });
    for (const s of alice.client.entities.mine(Ship)) s.thrust = 1;
    await t.host.tick(30);
    const ship = [...t.live.entities.all(Ship)][0]!;
    expect(ship.thrust).toBe(1);
    expect(ship.vx).toBeGreaterThan(0);
    expect(ship.x).toBeGreaterThan(0);
  });
});

describe("collision groups", () => {
  it("lets a character walk through what its collider's groups exclude", async () => {
    const Ghost = entity("ghost", { x: "f32", y: "f32", vy: "f32" });
    const Gate = entity("gate", { x: "f32", y: "f32", open: "bool" });
    // A gate in group 2 that a ghost, filtering group 2 out, passes; a closed gate is in group 1.
    const ghosts = physics({
      gravity: { x: 0, y: -10 },
      bodies: [
        body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
        body(Gate, {
          type: "fixed",
          colliders: (g) => RAPIER.ColliderDesc.cuboid(0.2, 2).setCollisionGroups(((g.open ? 0x0002 : 0x0001) << 16) | 0xffff),
        }),
        body(Ghost, {
          type: "character",
          colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4).setCollisionGroups((0x0001 << 16) | 0xfffd),
          control({ entity: g, move }, _input, dt) {
            g.vy -= 20 * dt;
            if (move(4 * dt, g.vy * dt) && g.vy < 0) g.vy = 0;
          },
        }),
      ],
    });
    const run = async (open: boolean) => {
      const room = testRoom(
        defineRoom({
          schema: defineSchema({ entities: [Wall, Gate, Ghost] }),
          tickRate: 30,
          stepper: ghosts,
          onCreate({ room }) {
            room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 });
            room.entities.create(Gate, { x: 3, y: 2, open });
            room.entities.create(Ghost, { x: 0, y: 1 });
          },
        }),
      );
      await room.wake();
      await room.host.tick(60);
      return [...room.live.entities.all(Ghost)][0]!.x;
    };
    expect(await run(false)).toBeLessThan(3);
    expect(await run(true)).toBeGreaterThan(6);
  });
});

describe("3D", () => {
  const Ball = entity("ball", { x: "f32", y: "f32", z: "f32", qx: "f32", qy: "f32", qz: "f32", qw: "f32" });
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32" });
  const balls = P3.physics({
    gravity: { x: 0, y: -10, z: 0 },
    bodies: [
      P3.body(Ball, { type: "dynamic", colliders: () => P3.RAPIER.ColliderDesc.ball(0.5) }),
      P3.body(Ground, { type: "fixed", colliders: () => P3.RAPIER.ColliderDesc.cuboid(50, 0.5, 50) }),
    ],
  });

  it("drops a ball onto the ground and saves it across hibernation", async () => {
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ball, Ground] }),
        tickRate: 30,
        stepper: balls,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5 });
          room.entities.create(Ball, { x: 1, y: 5, z: -2, qw: 1 });
        },
      }),
    );
    await room.wake();
    await room.host.tick(90);
    const ball = () => [...room.live.entities.all(Ball)][0]!;
    expect(ball().y).toBeCloseTo(0.5, 1);
    expect(ball().x).toBeCloseTo(1, 3);
    expect(ball().qw).toBeCloseTo(1, 3);
    const rested = ball().y;
    await room.hibernate();
    await room.wake();
    await room.host.tick(30);
    expect(ball().y).toBeCloseTo(rested, 3);
    expect(balls.rapierWorld(room.live.entities)!.bodies.len()).toBe(2);
  });
});

describe("3D rotation in a quat field", () => {
  const Ground = entity("ground", { x: "f32", y: "f32", z: "f32" });
  const MOTION = { vx: "f32", vy: "f32", vz: "f32", wx: "f32", wy: "f32", wz: "f32" } as const;
  const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", q: "quat", ...MOTION });
  const FourCrate = entity("crate", { x: "f32", y: "f32", z: "f32", ...FOUR, ...MOTION });
  const ground = P3.body(Ground, { type: "fixed", colliders: () => P3.RAPIER.ColliderDesc.cuboid(50, 0.5, 50) });
  const crate = () => P3.RAPIER.ColliderDesc.cuboid(0.5, 0.3, 0.2).setRestitution(0.3);
  const quats = P3.physics({ gravity: { x: 0, y: -10, z: 0 }, bodies: [ground, P3.body(Crate, { type: "dynamic", colliders: crate, rotation: "q" })] });
  const fours = P3.physics({ gravity: { x: 0, y: -10, z: 0 }, bodies: [ground, P3.body(FourCrate, { type: "dynamic", colliders: crate })] });
  const thrown = { x: 0.5, y: 4, z: -1, vx: 1, vz: 0.5, wx: 4, wy: -2, wz: 3 };
  const angle = (a: Quat, b: Quat) => 2 * Math.acos(Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)));
  const tumbling = (kind: Kind<any>, stepper: typeof quats, values: object) =>
    defineRoom({
      schema: defineSchema({ entities: [Ground, kind] }),
      tickRate: 30,
      stepper,
      onCreate({ room }) {
        room.entities.create(Ground, { y: -0.5 });
        room.entities.create(kind, values);
      },
    });

  it("tumbles a thrown crate exactly as qx, qy, qz, qw do, and saves it across hibernation", async () => {
    const a = testRoom(tumbling(Crate, quats, thrown));
    const b = testRoom(tumbling(FourCrate, fours, { ...thrown, qw: 1 }));
    await a.wake();
    await b.wake();
    let turned = 0;
    for (let i = 0; i < 90; i++) {
      await a.host.tick(1);
      await b.host.tick(1);
      const c = [...a.live.entities.all(Crate)][0]!;
      const o = [...b.live.entities.all(FourCrate)][0]!;
      // Exact, as Rapier keeps a rotation within 1e-6 of unit length, which a quat field stores
      // as is, as four f32 fields do.
      expect([c.x, c.y, c.z, c.q.x, c.q.y, c.q.z, c.q.w, c.wx, c.wy, c.wz]).toEqual([o.x, o.y, o.z, o.qx, o.qy, o.qz, o.qw, o.wx, o.wy, o.wz]);
      expect(Object.isFrozen(c.q)).toBe(true);
      turned = Math.max(turned, angle(c.q, { x: 0, y: 0, z: 0, w: 1 }));
    }
    expect(turned).toBeGreaterThan(1);
    const crateBody = () => quats.bodyOf(a.live.entities, [...a.live.entities.all(Crate)][0]!)!;
    for (let i = 0; i < 300 && !crateBody().isSleeping(); i++) await a.host.tick(1);
    expect(crateBody().isSleeping()).toBe(true);
    const rested = [...a.live.entities.all(Crate)][0]!.q;
    expect(angle(rested, { x: 0, y: 0, z: 0, w: 1 })).toBeGreaterThan(0.1);
    await a.hibernate();
    await a.wake();
    await a.host.tick(30);
    expect(angle([...a.live.entities.all(Crate)][0]!.q, rested)).toBeLessThan(1e-3);
  });

  it("teleports a body when room code sets its quat, and leaves a sleeping one's quat as it was", async () => {
    const room = testRoom(tumbling(Crate, quats, { y: 0.3 }));
    await room.wake();
    await room.host.tick(120);
    const c = [...room.live.entities.all(Crate)][0]!;
    const before = c.q;
    await room.host.tick(10);
    // A sleeping body's quat isn't set again, so it's the same object, unchanged.
    expect(c.q).toBe(before);
    const tipped = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    c.q = tipped;
    c.y = 2;
    await room.host.tick(1);
    const r = quats.bodyOf(room.live.entities, c)!.rotation();
    expect(angle(r, tipped)).toBeLessThan(1e-3);
  });

  it("rejects a rotation that isn't a quat field physics can own, or that two forms would hold", () => {
    const make = (kind: Kind<any>, rotation?: string) => () => P3.physics({ gravity: { x: 0, y: 0, z: 0 }, bodies: [P3.body(kind, { type: "dynamic", colliders: crate, rotation: rotation as never })] });
    expect(make(Crate, "spin")).toThrow('crate\'s body has rotation "spin", but crate has no field spin');
    expect(make(Crate, "x")).toThrow("crate.x must be a quat field to hold a body's rotation");
    const Owned = entity("owned", { x: "f32", y: "f32", z: "f32", q: "quat" }, { writable: ["q"] });
    expect(make(Owned, "q")).toThrow("owned.q is writable");
    const Both = entity("both", { x: "f32", y: "f32", z: "f32", q: "quat", ...FOUR });
    expect(make(Both, "q")).toThrow('both has qx, qy, qz, qw and its body has rotation "q"');
    const Flat = entity("flat", { x: "f32", y: "f32", q: "quat" });
    expect(() => physics({ gravity: { x: 0, y: 0 }, bodies: [body(Flat, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.ball(1), rotation: "q" } as never)] })).toThrow(
      "flat's body has rotation, which is for 3D bodies",
    );
  });

  it("says which body's rotation isn't finite, which a quat field can't hold", async () => {
    // Rapier normalises a rotation it's given, which makes a NaN part finite but an infinite one NaN.
    const spun = P3.physics({
      gravity: { x: 0, y: -10, z: 0 },
      bodies: [ground, P3.body(Crate, { type: "dynamic", colliders: crate, rotation: "q", control: ({ body: b }) => b.setRotation({ x: Number.POSITIVE_INFINITY, y: 0, z: 0, w: 1 }, true) })],
    });
    const room = testRoom(tumbling(Crate, spun, thrown));
    await room.wake();
    await expect(room.host.tick(1)).rejects.toThrow(/crate \d+'s body has a rotation that isn't finite, which its quat field q can't hold/);
  });

  describe("predicted", () => {
    type Spin = { twist: number };
    const Cube = entity("cube", { owner: "string", x: "f32", y: "f32", z: "f32", q: "quat", ...MOTION });
    const arena = (quat: boolean) => {
      const kind: Kind<any> = quat ? Cube : entity("cube", { owner: "string", x: "f32", y: "f32", z: "f32", ...FOUR, ...MOTION });
      const stepper = P3.physics<Spin>({
        gravity: { x: 0, y: -10, z: 0 },
        contacts: "accurate",
        bodies: [
          ground,
          P3.body(kind, {
            type: "dynamic",
            colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4),
            rotation: (quat ? "q" : undefined) as never,
            player: (c) => c.owner as string,
            control({ body: b }, input) {
              const t = input?.twist ?? 0;
              b.applyTorqueImpulse({ x: t * 0.2, y: t * 0.1, z: 0 }, true);
              b.applyImpulse({ x: t * 0.3, y: 0, z: 0 }, true);
            },
          }),
        ],
      });
      const def = defineRoom({
        schema: defineSchema({ entities: [Ground, kind] }),
        tickRate: 30,
        stepper,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5 });
        },
        onJoin(conn, { room }) {
          room.entities.create(kind, { owner: conn.player, x: conn.player === "alice" ? -3 : 3, y: 2, ...(quat ? {} : { qw: 1 }) });
        },
      });
      const mine = (r: { player: string; entities: { all(k: Kind<any>): Iterable<Entity> } }) => [...r.entities.all(kind)].find((c) => (c as any).owner === r.player) as any;
      return { stepper, def, mine };
    };

    it("predicts a cube its input tumbles as it does with qx, qy, qz, qw, and passes checkDeterminism", async () => {
      const runs = [];
      for (const quat of [true, false]) {
        const { stepper, def, mine } = arena(quat);
        const t = testRoom(def);
        const alice = await t.connect({ player: "alice", network: { rttMs: 100 } });
        let n = 0;
        const me = alice.predict(stepper, { find: mine, sample: () => ({ twist: Math.sin(n++ / 15) }) });
        await t.host.tick(240);
        const cube = mine({ player: "alice", entities: t.live.entities });
        runs.push({ mispredictions: me.mispredictions, at: [cube.x, cube.y, cube.z], turn: quat ? [cube.q.x, cube.q.y, cube.q.z, cube.q.w] : [cube.qx, cube.qy, cube.qz, cube.qw] });
      }
      expect(runs[0]).toEqual(runs[1]);
      // Each after it lands, where the client's first contacts differ from the room's.
      expect(runs[0]!.mispredictions).toBeLessThan(10);
      expect(Math.abs(runs[0]!.turn[3]!)).toBeLessThan(0.99);
      const { def, mine } = arena(true);
      const d = testRoom(def);
      const bob = await d.connect({ player: "bob" });
      await d.checkDeterminism({ clients: [bob], find: mine, input: (tick) => ({ twist: tick % 40 < 20 ? 1 : -1 }), ticks: 60 });
    }, 30_000);

    it("interpolates another player's tumbling cube along the arc between the room's rotations", async () => {
      const { stepper, def, mine } = arena(true);
      const t = testRoom(def);
      const alice = await t.connect({ player: "alice" });
      const bob = await t.connect({ player: "bob" });
      let n = 0;
      bob.predict(stepper, { find: mine, sample: () => ({ twist: n++ % 60 < 30 ? 1 : -1 }) });
      const theirs = alice.client.interpolate(Cube, ["q"]);
      const rotations: Quat[] = [];
      const drawn: Quat[] = [];
      for (let i = 0; i < 300; i++) {
        await t.host.advance(10);
        const cube = [...t.live.entities.all(Cube)].find((c) => c.owner === "bob")!;
        if (rotations.at(-1) !== cube.q) rotations.push(cube.q);
        const seen = [...alice.client.entities.all(Cube)].find((c) => c.owner === "bob");
        if (seen && i > 50) drawn.push(theirs.get(seen).q);
      }
      // Each drawn rotation is on the shortest arc between two the room had a tick apart.
      let between = 0;
      for (const q of drawn) {
        expect(Math.hypot(q.x, q.y, q.z, q.w)).toBeCloseTo(1, 6);
        const on = rotations.some((a, k) => k > 0 && angle(rotations[k - 1]!, q) + angle(q, a) - angle(rotations[k - 1]!, a) < 1e-3);
        expect(on).toBe(true);
        if (!rotations.some((a) => angle(a, q) < 1e-6)) between++;
      }
      expect(between).toBeGreaterThan(drawn.length / 2);
    }, 30_000);
  });

  it("turns an attached body's offset with a parent's quat, and the body with it", async () => {
    const Turntable = entity("turntable", { x: "f32", y: "f32", z: "f32", q: "quat", speed: "f32" });
    const Lamp = entity("lamp", { x: "f32", y: "f32", z: "f32", q: "quat", vx: "f32", vy: "f32", vz: "f32", on: "u32" });
    const lamps = P3.physics({
      gravity: { x: 0, y: -10, z: 0 },
      bodies: [
        ground,
        P3.body(Turntable, {
          type: "kinematic",
          rotation: "q",
          colliders: () => P3.RAPIER.ColliderDesc.cuboid(0.5, 0.1, 0.5),
          control({ entity: t, body: b, tick }, _input, dt) {
            const half = (t.speed * tick * dt) / 2;
            b.setNextKinematicRotation({ x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) });
          },
        }),
        P3.body(Lamp, { type: "dynamic", rotation: "q", colliders: () => P3.RAPIER.ColliderDesc.ball(0.1), attach: (l) => (l.on ? { to: l.on, offset: [1, 0, 0] } : undefined) }),
      ],
    });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Ground, Turntable, Lamp] }),
        tickRate: 30,
        stepper: lamps,
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5 });
          const table = room.entities.create(Turntable, { y: 2, speed: 1 });
          room.entities.create(Lamp, { on: table.id });
        },
      }),
    );
    await t.wake();
    await t.host.tick(20);
    const table = [...t.live.entities.all(Turntable)][0]!;
    const lamp = [...t.live.entities.all(Lamp)][0]!;
    const turned = 2 * Math.atan2(table.q.z, table.q.w);
    expect(turned).toBeGreaterThan(0.3);
    expect(lamp.x).toBeCloseTo(table.x + Math.cos(turned), 4);
    expect(lamp.y).toBeCloseTo(table.y + Math.sin(turned), 4);
    expect(lamp.q).toEqual(table.q);
  });

  it("casts a ray against a body where room.rewind had its quat", async () => {
    const Bar = entity("bar", { x: "f32", y: "f32", z: "f32", q: "quat" });
    const poses = defineHistory(Bar, ["x", "y", "z", "q"]);
    const upright = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    const bars = P3.physics({ gravity: { x: 0, y: 0, z: 0 }, bodies: [P3.body(Bar, { type: "kinematic", rotation: "q", colliders: () => P3.RAPIER.ColliderDesc.cuboid(2, 0.1, 0.1) })] });
    const t = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Bar] }),
        tickRate: 30,
        stepper: bars,
        history: [poses],
        onCreate({ room }) {
          room.entities.create(Bar, { q: upright });
        },
        onTick({ room }) {
          // Upright to tick 10, then lying flat along x.
          if (room.tick === 11) for (const b of room.entities.all(Bar)) b.q = { x: 0, y: 0, z: 0, w: 1 };
        },
      }),
    );
    await t.wake();
    await t.host.tick(20);
    // A ray 1.5 above the bar's centre reaches it only while it stands upright.
    const ray = new P3.RAPIER.Ray({ x: 0, y: 1.5, z: -10 }, { x: 0, y: 0, z: 1 });
    const shape = () => new P3.RAPIER.Cuboid(2, 0.1, 0.1);
    const at = (tick: number) => [...t.live.rewind(poses, tick).values()];
    expect(P3.castRay(ray, 100, at(5), shape, (b) => b.q)?.toi).toBeCloseTo(9.9, 4);
    expect(P3.castRay(ray, 100, at(15), shape, (b) => b.q)).toBeUndefined();
    expect(() => P3.castRay(ray, 100, at(5), shape)).toThrow("castRay: a target has a quat field q, which castRay doesn't read without being told to; pass rotation, such as (t) => t.q");
    // Between ticks, a quat turns the short way, halfway at the half tick.
    const half = at(10.5)[0]!.q;
    expect(angle(half, upright)).toBeCloseTo(Math.PI / 4, 4);
    expect(Object.isFrozen(half)).toBe(true);
  });
});

describe("castRay", () => {
  it("hits the nearest target in 2D, rotated by angle", () => {
    const ray = new RAPIER.Ray({ x: -10, y: 0 }, { x: 1, y: 0 });
    const square = () => new RAPIER.Cuboid(0.5, 0.5);
    const targets = [
      { id: 1, x: 5, y: 0 },
      { id: 2, x: 0, y: 0 },
      { id: 3, x: 3, y: 2 },
    ];
    const hit = castRay(ray, 100, targets, square);
    expect(hit?.target.id).toBe(2);
    expect(hit?.toi).toBeCloseTo(9.5, 5);
    expect(castRay(ray, 9, targets, square)).toBeUndefined();
    // A 4 by 0.2 bar centred 1.5 above the ray reaches it only when it stands upright.
    const bar = () => new RAPIER.Cuboid(2, 0.1);
    expect(castRay(ray, 100, [{ x: 0, y: 1.5, angle: Math.PI / 2 }], bar)?.toi).toBeCloseTo(9.9, 5);
    expect(castRay(ray, 100, [{ x: 0, y: 1.5 }], bar)).toBeUndefined();
  });

  it("checks a shot against a 3D character where the shooter saw it", async () => {
    const Soldier = entity("soldier", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32" });
    const Ground = entity("ground", { x: "f32", y: "f32", z: "f32" });
    const poses = defineHistory(Soldier, ["x", "y", "z"]);
    type Shot = { dx: number; fire?: { from: number[]; dir: number[] } };
    const soldiers = P3.physics<Shot>({
      gravity: { x: 0, y: -9.81, z: 0 },
      bodies: [
        P3.body(Ground, { type: "fixed", colliders: () => P3.RAPIER.ColliderDesc.cuboid(50, 0.5, 50) }),
        P3.body(Soldier, {
          type: "character",
          colliders: () => P3.RAPIER.ColliderDesc.capsule(0.5, 0.3),
          player: (s) => s.owner,
          control({ entity: s, move }, input, dt) {
            s.vy -= 9.81 * dt;
            if (move((input?.dx ?? 0) * 6 * dt, s.vy * dt, 0) && s.vy < 0) s.vy = 0;
          },
        }),
      ],
    });
    const vector = ([x, y, z]: number[]) => ({ x: x!, y: y!, z: z! });
    const hits: (string | undefined)[] = [];
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ entities: [Soldier, Ground] }),
        tickRate: 30,
        stepper: soldiers,
        history: [poses],
        onCreate({ room }) {
          room.entities.create(Ground, { y: -0.5 });
        },
        onJoin(conn, { room }) {
          conn.data.soldier = room.entities.create(Soldier, { owner: conn.player, x: conn.player === "target" ? 0 : -20, y: 1 });
        },
        onTick({ room }) {
          for (const conn of room.connections.values()) {
            const fire = (conn.input as Shot | undefined)?.fire;
            if (!fire) continue;
            const others = [...room.rewind(poses, conn.viewTick).values()].filter((s) => s.id !== conn.data.soldier.id);
            const hit = P3.castRay(new P3.RAPIER.Ray(vector(fire.from), vector(fire.dir)), 100, others, () => new P3.RAPIER.Capsule(0.5, 0.3));
            hits.push(hit && (room.entities.get(hit.target.id) as RoomEntity<typeof Soldier> | undefined)?.owner);
          }
        },
      }),
    );
    const target = await room.connect({ player: "target" });
    const shooter = await room.connect({ player: "shooter" });
    await room.host.tick(20);
    const run = target.predict(soldiers, { find: (r) => [...r.entities.all(Soldier)].find((s) => s.owner === "target"), sample: () => ({ dx: 1 }) });
    await room.host.tick(15);
    run.stop();

    const now = room.live.tick;
    const view = now - 5;
    const live = [...room.live.entities.all(Soldier)].find((s) => s.owner === "target")!;
    const seen = room.live.rewind(poses, view).get(live.id)!;
    expect(live.x - seen.x).toBeGreaterThan(0.9);
    // Straight down onto where the shooter saw the target: a hit then, a miss now.
    const down = (seq: number, tick: number, view: number) => ({
      seq,
      tick,
      view,
      reckon: 0,
      payload: new TextEncoder().encode(JSON.stringify({ dx: 0, fire: { from: [seen.x, seen.y + 5, seen.z], dir: [0, -1, 0] } })),
    });
    shooter.client.sendRaw(encodeClient({ type: "input", inputs: [down(1, now + 1, view), down(2, now + 2, now + 1)] }), true);
    await room.host.tick(2);
    expect(hits).toEqual(["target", undefined]);
  });
});

describe("events from a control", () => {
  const Jump = entity("jump", { y: "f32" });
  const Jumper = entity("jumper", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool" });
  const jumping = physics<boolean>({
    gravity: { x: 0, y: -10 },
    parseInput: (raw) => raw === true,
    bodies: [
      body(Wall, { type: "fixed", colliders: (w) => RAPIER.ColliderDesc.cuboid(w.w / 2, w.h / 2) }),
      body(Jumper, {
        type: "character",
        colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
        player: (r) => r.owner,
        control({ entity: r, move, emit }, jump, dt) {
          if (jump && r.grounded) {
            r.vy = 8;
            emit(Jump, { y: r.y });
          } else r.vy -= 20 * dt;
          r.grounded = move(0, r.vy * dt);
          if (r.grounded && r.vy < 0) r.vy = 0;
        },
      }),
    ],
  });
  const jumpRoom = defineRoom({
    tickRate: 30,
    schema: defineSchema({ entities: [Wall, Jumper], events: [Jump] }),
    stepper: jumping,
    onCreate: ({ room }) => void room.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 }),
    onJoin: (c, { room }) => void room.entities.create(Jumper, { owner: c.player, x: 0, y: 0.8 }),
  });

  it("predicts an event a control emits, and the room confirms it", async () => {
    const room = testRoom(jumpRoom);
    const alice = await room.connect({ player: "alice" });
    let jump = false;
    const p = alice.predict(jumping, { find: (c) => [...c.entities.all(Jumper)].find((j) => j.owner === c.player) as never, sample: () => jump });
    const seen: string[] = [];
    p.onEvent(Jump, { predict: () => seen.push("predict"), confirm: () => seen.push("confirm"), reject: () => seen.push("reject") });
    await room.host.tick(30);
    jump = true;
    await room.host.tick(1);
    jump = false;
    await room.host.tick(10);
    expect(seen).toEqual(["predict", "confirm"]);
  });

  it("runs the room's handler once for each event a control emits, after the step", async () => {
    const heard: string[] = [];
    const room = testRoom(
      defineRoom({
        tickRate: 30,
        schema: defineSchema({ entities: [Wall, Jumper], events: [Jump] }),
        stepper: jumping,
        events: {
          jump(jump, { room: r, player, connection }) {
            const jumper = [...r.entities.all(Jumper)].find((j) => j.owner === player)!;
            heard.push(`${player} on ${connection?.player} jumped from ${jump.y.toFixed(1)}, rising at ${jumper.vy}`);
          },
        },
        onCreate: ({ room: r }) => void r.entities.create(Wall, { x: 0, y: -0.5, w: 40, h: 1 }),
        onJoin: (c, { room: r }) => void r.entities.create(Jumper, { owner: c.player, x: 0, y: 0.8 }),
      }),
    );
    const alice = await room.connect({ player: "alice" });
    let jump = false;
    alice.predict(jumping, { find: (c) => [...c.entities.all(Jumper)].find((j) => j.owner === c.player) as never, sample: () => jump });
    await room.host.tick(30);
    jump = true;
    await room.host.tick(1);
    jump = false;
    await room.host.tick(10);
    expect(heard).toEqual(["alice on alice jumped from 0.7, rising at 8"]);
  });
});
