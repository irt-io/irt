import type { Entity } from "@irtio/protocol";
import { defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { body, physics, type PhysicsStepper, RAPIER } from "./rapier3d.js";

// A small block world: 3 x 3 chunks of 16 x 16 x 16 blocks, each a fixed body with a voxel
// collider, with flat ground whose top is at y = 8.
const CHUNK = 16;
const CHUNKS = 3;
const GROUND = 8;

const Chunk = entity("chunk", { x: "f32", y: "f32", z: "f32", rev: "u32", blocks: "bytes" });
const Player = entity("player", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32", grounded: "bool" });
const Crate = entity("crate", { x: "f32", y: "f32", z: "f32" });

const chunkId = (cx: number, cz: number) => 2 + cx + cz * CHUNKS;
const indexOf = (lx: number, y: number, lz: number) => lx + lz * CHUNK + y * CHUNK * CHUNK;
const voxelOf = (i: number): [number, number, number] => [i % CHUNK, Math.floor(i / (CHUNK * CHUNK)), Math.floor(i / CHUNK) % CHUNK];

function ground(): Uint8Array {
  const blocks = new Uint8Array(CHUNK * CHUNK * CHUNK);
  blocks.fill(1, 0, indexOf(0, GROUND, 0));
  return blocks;
}

function voxelsOf(blocks: Uint8Array): RAPIER.ColliderDesc {
  const coords: number[] = [];
  for (let i = 0; i < blocks.length; i++) if (blocks[i]) coords.push(...voxelOf(i));
  return RAPIER.ColliderDesc.voxels(new Int32Array(coords), { x: 1, y: 1, z: 1 });
}

let made = 0;
let reshaped = 0;

function world(how: "rebuild" | "reshape"): PhysicsStepper<{ mx: number }> {
  return physics<{ mx: number }>({
    gravity: { x: 0, y: -28, z: 0 },
    bodies: [
      body(Chunk, {
        type: "fixed",
        colliders: (c) => {
          made++;
          return voxelsOf(c.blocks);
        },
        shapeKey: (c) => c.rev,
        reshape:
          how === "rebuild"
            ? undefined
            : ([collider], c, before) => {
                reshaped++;
                for (let i = 0; i < c.blocks.length; i++) {
                  if (!c.blocks[i] !== !before.blocks[i]) collider!.setVoxel(...voxelOf(i), c.blocks[i] !== 0);
                }
              },
      }),
      body(Crate, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.4, 0.4, 0.4) }),
      body(Player, {
        type: "character",
        colliders: () => RAPIER.ColliderDesc.capsule(0.5, 0.3),
        player: (p) => p.owner,
        character: (c) => c.enableSnapToGround(0.2),
        control({ entity: p, move }, input, dt) {
          p.vy = Math.max(-40, p.vy - 28 * dt);
          p.grounded = move((input?.mx ?? 0) * 5 * dt, p.vy * dt, 0);
          if (p.grounded && p.vy < 0) p.vy = 0;
        },
      }),
    ],
  });
}

/** Where a player stands: across the edge between chunks (0, 0) and (0, 1), on x = 8.5. */
const SPAWN = { x: 8.5, y: GROUND + 0.8 + 0.1, z: 15.9 };

function blockWorld(stepper: PhysicsStepper<{ mx: number }>, opts: { crate?: boolean } = {}) {
  return defineRoom({
    schema: defineSchema({ entities: [Chunk, Player, Crate] }),
    tickRate: 20,
    stepper,
    onCreate({ room }) {
      for (let cz = 0; cz < CHUNKS; cz++) {
        for (let cx = 0; cx < CHUNKS; cx++) {
          room.entities.create(Chunk, { x: cx * CHUNK, z: cz * CHUNK, blocks: ground() }, { id: chunkId(cx, cz) });
        }
      }
      if (opts.crate) room.entities.create(Crate, { x: 24.5, y: GROUND + 0.5, z: 24.5 });
    },
    onJoin(conn, { room }) {
      if (![...room.entities.all(Player)].some((p) => p.owner === conn.player)) room.entities.create(Player, { owner: conn.player, ...SPAWN });
    },
    onMessage(m, { room }) {
      const { x, y, z } = m as { x: number; y: number; z: number };
      dig(room.entities.get(chunkId(Math.floor(x / CHUNK), Math.floor(z / CHUNK))) as RoomEntity<typeof Chunk>, x % CHUNK, y, z % CHUNK);
    },
  });
}

function dig(chunk: RoomEntity<typeof Chunk>, lx: number, y: number, lz: number, block = 0): void {
  chunk.patch("blocks", indexOf(lx, y, lz), new Uint8Array([block]));
  chunk.rev += 1;
}

const mine = (r: { player: string; entities: { all(k: typeof Player): Iterable<Entity<typeof Player>> } }) =>
  [...r.entities.all(Player)].find((e) => e.owner === r.player);

describe("changing shapes", () => {
  for (const how of ["rebuild", "reshape"] as const) {
    it(`drops a player into a hole dug under her, on the room and in her prediction (${how})`, async () => {
      const stepper = world(how);
      const t = testRoom(blockWorld(stepper));
      const alice = await t.connect({ player: "alice" });
      const me = alice.predict(stepper, { find: mine, sample: () => ({ mx: 0 }) });
      await t.host.tick(20);
      const p = mine({ player: "alice", entities: t.live.entities })!;
      expect(p.y).toBeCloseTo(GROUND + 0.8, 1);
      const before = { made, reshaped };

      // Two blocks deep under both of the chunks she stands across, wider than the capsule.
      for (const z of [15, 16]) for (const x of [8, 9]) for (const y of [GROUND - 1, GROUND - 2]) alice.send({ x, y, z });
      await t.host.tick(20);
      expect(p.y).toBeCloseTo(GROUND - 2 + 0.8, 1);
      expect(me.settled).toBe(true);
      expect(me.entity!.y).toBe(p.y);
      if (how === "reshape") {
        expect(made).toBe(before.made);
        expect(reshaped).toBeGreaterThan(before.reshaped);
      } else {
        expect(made).toBeGreaterThan(before.made);
      }
    });
  }

  it("wakes a sleeping body when what it rests on changes", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper, { crate: true }));
    await t.wake();
    await t.host.tick(100);
    const crate = [...t.live.entities.all(Crate)][0]!;
    expect(stepper.bodyOf(t.live.entities, crate)!.isSleeping()).toBe(true);
    dig(t.live.entities.get(chunkId(1, 1)) as RoomEntity<typeof Chunk>, 8, GROUND - 1, 8);
    await t.host.tick(20);
    expect(crate.y).toBeCloseTo(GROUND - 1 + 0.4, 1);
  });
});

describe("changing shapes in place", () => {
  it("blocks a character with blocks placed above the chunk's old bounds in the same tick", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper));
    const alice = await t.connect({ player: "alice" });
    alice.predict(stepper, { find: mine, sample: () => ({ mx: 1 }) });
    const p = () => mine({ player: "alice", entities: t.live.entities })!;
    await t.host.tick();
    for (let i = 0; i < 40 && p().x < 9.45; i++) await t.host.tick();
    expect(p().x).toBeGreaterThan(9.45);
    // A wall at x = 10, two blocks high from the top of the ground, across both chunks under her.
    for (const [cz, lz] of [
      [0, 15],
      [1, 0],
    ] as const) {
      const chunk = t.live.entities.get(chunkId(0, cz)) as RoomEntity<typeof Chunk>;
      for (const y of [GROUND, GROUND + 1]) dig(chunk, 10, y, lz, 1);
    }
    await t.host.tick(10);
    expect(p().x).toBeLessThan(10 - 0.3);
  });
});

describe("finding bodies", () => {
  it("maps entities to bodies, and bodies and colliders back to entities", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper));
    await t.connect({ player: "alice" });
    await t.host.tick();
    const entities = t.live.entities;
    const chunk = entities.get(chunkId(2, 1))!;
    const b = stepper.bodyOf(entities, chunk)!;
    expect(b.translation()).toEqual({ x: 32, y: 0, z: 16 });
    expect(stepper.bodyOf(entities, chunk.id)!.handle).toBe(b.handle);
    expect(stepper.entityOf(entities, b)).toBe(chunk);

    const ray = new RAPIER.Ray({ x: 40.5, y: 12, z: 20.5 }, { x: 0, y: -1, z: 0 });
    const hit = stepper.rapierWorld(entities)!.castRay(ray, 10, true)!;
    expect(stepper.entityOf(entities, hit.collider)).toBe(chunk);
    const p = mine({ player: "alice", entities })!;
    expect(stepper.entityOf(entities, stepper.bodyOf(entities, p)!)).toBe(p);
    expect(stepper.bodyOf(entities, 9999)).toBeUndefined();
  });
});

describe("saving", () => {
  it("saves no Rapier world without dynamic bodies, and makes it again from the entities on wake", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper));
    await t.connect({ player: "alice" });
    await t.host.tick(20);
    const { y } = mine({ player: "alice", entities: t.live.entities })!;
    // Dug after her colliders were made: the wake must make them from the blocks as they are.
    const chunk = t.live.entities.get(chunkId(1, 0)) as RoomEntity<typeof Chunk>;
    for (const lx of [8, 9]) for (const lz of [4, 5]) dig(chunk, lx, GROUND - 1, lz);
    await t.host.tick();
    await t.hibernate();
    expect(t.stored().stepper).toBeUndefined();

    await t.wake();
    await t.host.tick(20);
    const p = mine({ player: "alice", entities: t.live.entities })!;
    expect(p.y).toBe(y);
    p.x = 25;
    p.z = 5;
    await t.host.tick(20);
    expect(p.y).toBeCloseTo(GROUND - 1 + 0.8, 1);
  });

  it("keeps colliders restored from a saved world whose shape key still matches", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper, { crate: true }));
    await t.wake();
    await t.host.tick(60);
    await t.hibernate();
    const before = { made, reshaped };
    await t.wake();
    await t.host.tick();
    expect(made).toBe(before.made);
    // And reshapes them in place when they next change.
    dig(t.live.entities.get(chunkId(1, 1)) as RoomEntity<typeof Chunk>, 8, GROUND - 1, 8);
    await t.host.tick(20);
    expect(made).toBe(before.made);
    expect(reshaped).toBe(before.reshaped + 1);
    expect([...t.live.entities.all(Crate)][0]!.y).toBeCloseTo(GROUND - 1 + 0.4, 1);
  });

  it("makes colliders restored from a saved world again when their entity changed after the save", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper, { crate: true }));
    await t.wake();
    await t.host.tick(60);
    await t.hibernate();
    expect(t.stored().stepper).toBeInstanceOf(Uint8Array);
    await t.wake();
    // Newer than the base: a crash restarts from the saved world plus this change.
    dig(t.live.entities.get(chunkId(1, 1)) as RoomEntity<typeof Chunk>, 8, GROUND - 1, 8);
    await t.host.tick();
    await t.host.crash();
    await t.host.tick(20);
    expect([...t.live.entities.all(Crate)][0]!.y).toBeCloseTo(GROUND - 1 + 0.4, 1);
  });
});

describe("standing still", () => {
  it("keeps an idle capsule that snaps to the ground still across voxel edges", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper));
    const alice = await t.connect({ player: "alice" });
    const me = alice.predict(stepper, { find: mine, sample: () => ({ mx: 0 }) });
    await t.host.tick(20);
    const p = mine({ player: "alice", entities: t.live.entities })!;
    const corrections = me.mispredictions;
    const heights = new Set<number>();
    for (let i = 0; i < 40; i++) {
      await t.host.tick();
      heights.add(p.y);
    }
    expect([...heights]).toEqual([p.y]);
    expect(me.settled).toBe(true);
    expect(me.mispredictions).toBe(corrections);
  });

  it("still walks", async () => {
    const stepper = world("reshape");
    const t = testRoom(blockWorld(stepper));
    const alice = await t.connect({ player: "alice" });
    let mx = 1;
    const me = alice.predict(stepper, { find: mine, sample: () => ({ mx }) });
    await t.host.tick(20);
    mx = 0;
    await t.host.tick(10);
    const p = mine({ player: "alice", entities: t.live.entities })!;
    expect(p.x).toBeGreaterThan(SPAWN.x + 4);
    expect(p.y).toBeCloseTo(GROUND + 0.8, 1);
    expect(me.entity!.x).toBe(p.x);
  });
});
