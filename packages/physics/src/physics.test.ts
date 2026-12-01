import { encodeClient, type Entity } from "@irtio/protocol";
import { defineHistory, defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";
import { createTestHost, testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { body, castRay, physics, RAPIER } from "./rapier2d.js";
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
