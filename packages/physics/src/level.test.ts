import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "@irtio/cli";
import type { Entity } from "@irtio/protocol";
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { body, castRay, type Level, physics, RAPIER, trimesh } from "./rapier3d.js";

/**
 * A level as an editor exports it: a floor 20 m square whose top is at y = 0, a wall 1 m thick
 * along x = 5 to 6, and two empty nodes, a spawn and a flag, as a binary glTF. Each face has
 * its own four vertices.
 */
function levelGlb(floor = 0): Uint8Array {
  const positions: number[] = [];
  const indices: number[] = [];
  const box = (min: number[], max: number[]) => {
    const faces: [number, number, number, number][] = [
      [0, 1, 1, 2],
      [0, 0, 2, 1],
      [1, 1, 2, 0],
      [1, 0, 0, 2],
      [2, 1, 0, 1],
      [2, 0, 1, 0],
    ];
    for (const [axis, side, u, v] of faces) {
      const base = positions.length / 3;
      for (const [a, b] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]) {
        const p = [0, 0, 0];
        p[axis] = side ? max[axis]! : min[axis]!;
        p[u] = a ? max[u]! : min[u]!;
        p[v] = b ? max[v]! : min[v]!;
        positions.push(...p);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  };
  box([-10, floor - 1, -10], [10, floor, 10]);
  box([5, 0, -10], [6, 3, 10]);
  return glbOf(positions, indices, [
    { name: "spawn", translation: [0, 2, 0] },
    { name: "flag", translation: [-4, 0, 3], rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
  ]);
}

/** A flat floor at y = 0 of `n` by `n` squares `step` wide, two triangles each. */
function tiledGlb(n: number, step: number): Uint8Array {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let z = 0; z <= n; z++) for (let x = 0; x <= n; x++) positions.push(x * step, 0, z * step);
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const i = z * (n + 1) + x;
      indices.push(i, i + n + 1, i + 1, i + 1, i + n + 1, i + n + 2);
    }
  }
  return glbOf(positions, indices, []);
}

/** A binary glTF of one mesh, in a node of its own, beside `empties`. */
function glbOf(positions: number[], indices: number[], empties: object[]): Uint8Array {
  const bin = Buffer.concat([Buffer.from(new Float32Array(positions).buffer), Buffer.from(new Uint32Array(indices).buffer)]);
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, ...empties.map((_, i) => i + 1)] }],
    nodes: [{ name: "arena", mesh: 0 }, ...empties],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3" },
      { bufferView: 1, componentType: 5125, count: indices.length, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.length * 4 },
      { buffer: 0, byteOffset: positions.length * 4, byteLength: indices.length * 4 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const chunk = (type: number, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, data]);
  };
  const chunks = Buffer.concat([chunk(0x4e4f534a, text), chunk(0x004e4942, bin)]);
  const header = Buffer.alloc(12);
  header.write("glTF", 0, "ascii");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + chunks.length, 8);
  return Buffer.concat([header, chunks]);
}

/** A glTF's bytes as `irt physics bake` writes them, by default the level's with the floor's top at 0. */
async function bake(glb = levelGlb()): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "irt-level-"));
  writeFileSync(join(dir, "arena.glb"), glb);
  const errors: string[] = [];
  const code = await run(["physics", "bake", "arena.glb"], { cwd: dir, env: {}, out: () => {}, err: (l) => errors.push(l) });
  expect(errors).toEqual([]);
  expect(code).toBe(0);
  return new Uint8Array(readFileSync(join(dir, "arena.bin")));
}

let bytes: Uint8Array;
let level: Level;

beforeAll(async () => {
  bytes = await bake();
  level = trimesh(bytes);
});

const Arena = entity("arena", { x: "f32", y: "f32", z: "f32" });
const Ball = entity("ball", { x: "f32", y: "f32", z: "f32", q: "quat" });
const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32" });
const schema = defineSchema({ entities: [Arena, Ball, Runner] });

/** The arena's stepper and room, reading the level from `current` whenever they make its body. */
function arena(current: Level | (() => Level)) {
  const levelNow = typeof current === "function" ? current : () => current;
  const stepper = physics<{ dx: number }>({
    gravity: { x: 0, y: -10, z: 0 },
    bodies: [
      body(Arena, { type: "fixed", colliders: () => levelNow().collider(), shapeKey: () => levelNow().hash }),
      body(Ball, { type: "dynamic", rotation: "q", colliders: () => RAPIER.ColliderDesc.ball(0.5) }),
      body(Runner, {
        type: "character",
        colliders: () => RAPIER.ColliderDesc.capsule(0.5, 0.3),
        player: (r) => r.owner,
        character: (c) => c.enableSnapToGround(0.2),
        control({ entity: r, move }, input, dt) {
          r.vy -= 10 * dt;
          if (move((input?.dx ?? 0) * 4 * dt, r.vy * dt, 0) && r.vy < 0) r.vy = 0;
        },
      }),
    ],
  });
  const room = defineRoom({
    schema,
    tickRate: 30,
    stepper,
    onCreate({ room }) {
      room.entities.create(Arena, {});
      const spawn = levelNow().points.get("spawn")!;
      room.entities.create(Ball, { x: spawn.x - 2, y: spawn.y + 3, z: spawn.z });
    },
    onJoin(conn, { room }) {
      const spawn = levelNow().points.get("spawn")!;
      room.entities.create(Runner, { owner: conn.player, x: spawn.x, y: spawn.y, z: spawn.z });
    },
  });
  return { stepper, room };
}

const mine = (r: { player: string; entities: { all(k: typeof Runner): Iterable<Entity<typeof Runner>> } }) => [...r.entities.all(Runner)].find((e) => e.owner === r.player);

describe("a level baked from glTF", () => {
  it("has the mesh welded, and the empty nodes as points", () => {
    // Two boxes of 8 corners and 12 triangles each.
    expect(level.vertices).toHaveLength(16 * 3);
    expect(level.indices).toHaveLength(24 * 3);
    expect([...level.points.keys()]).toEqual(["spawn", "flag"]);
    const flag = level.points.get("flag")!;
    expect([flag.x, flag.y, flag.z]).toEqual([-4, 0, 3]);
    expect(flag.rotation.y).toBeCloseTo(Math.SQRT1_2, 6);
    expect(flag.rotation.w).toBeCloseTo(Math.SQRT1_2, 6);
    expect(trimesh(bytes.slice().buffer).points.get("spawn")!.y).toBe(2);
  });

  it("is hit by a ray cast in the room's world, as the level's entity", async () => {
    const { stepper, room } = arena(level);
    const t = testRoom(room);
    await t.wake();
    await t.host.tick(1);
    const world = stepper.rapierWorld(t.live.entities)!;
    const down = world.castRay(new RAPIER.Ray({ x: -3, y: 10, z: 0 }, { x: 0, y: -1, z: 0 }), 100, true);
    expect(down!.timeOfImpact).toBeCloseTo(10, 4);
    expect(stepper.entityOf(t.live.entities, down!.collider)!.kind).toBe(Arena);
    const across = world.castRay(new RAPIER.Ray({ x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 }), 100, true);
    expect(across!.timeOfImpact).toBeCloseTo(5, 4);
  });

  it("is hit by castRay with no Rapier world, at the target's pose", () => {
    const shape = level.collider().shape;
    const hit = castRay(new RAPIER.Ray({ x: 0, y: 1, z: 0 }, { x: 1, y: 0, z: 0 }), 100, [{ x: -2, y: 0, z: 0 }], () => shape);
    expect(hit!.toi).toBeCloseTo(3, 4);
  });

  it("stops a falling ball and a running character, on the room and in the character's prediction", async () => {
    const { room } = arena(level);
    // The client's stepper reads its own copy of the file, as a client that fetched it does.
    const { stepper } = arena(trimesh(new Uint8Array(bytes).buffer));
    const t = testRoom(room);
    const alice = await t.connect({ player: "alice" });
    let samples = 0;
    // Runs into the wall, then stands, so the prediction can settle.
    const me = alice.predict(stepper, { find: mine, sample: () => ({ dx: samples++ < 90 ? 1 : 0 }) });
    await t.host.tick(120);
    const ball = [...t.live.entities.all(Ball)][0]!;
    expect(ball.y).toBeCloseTo(0.5, 1);
    const runner = mine({ player: "alice", entities: t.live.entities })!;
    // Stopped by the wall at x = 5, less the capsule's radius.
    expect(runner.x).toBeCloseTo(4.7, 1);
    expect(runner.y).toBeCloseTo(0.8, 1);
    expect(me.settled).toBe(true);
    expect(me.mispredictions).toBe(0);
  });

  it("is saved with the world across hibernation", async () => {
    const { room } = arena(level);
    const t = testRoom(room);
    await t.wake();
    await t.host.tick(60);
    const ball = () => [...t.live.entities.all(Ball)][0]!;
    const rested = ball().y;
    await t.hibernate();
    await t.wake();
    await t.host.tick(30);
    expect(ball().y).toBeCloseTo(rested, 3);
  });

  it("makes the collider again on wake when the level was baked again, by its hash as the shape key", async () => {
    let current = level;
    const { room } = arena(() => current);
    const t = testRoom(room);
    await t.wake();
    await t.host.tick(90);
    const ball = () => [...t.live.entities.all(Ball)][0]!;
    expect(ball().y).toBeCloseTo(0.5, 1);
    await t.hibernate();
    // The next build's level, with the floor 2 m lower.
    current = trimesh(await bake(levelGlb(-2)));
    expect(current.hash).not.toBe(level.hash);
    expect(trimesh(new Uint8Array(bytes)).hash).toBe(level.hash);
    await t.wake();
    await t.host.tick(90);
    expect(ball().y).toBeCloseTo(-1.5, 1);
  });

  it("refuses bytes that aren't a level, are cut short or come from a newer format", () => {
    expect(() => trimesh(new Uint8Array(40))).toThrow(new TypeError("trimesh: these bytes aren't a level from irt physics bake"));
    expect(() => trimesh(bytes.subarray(0, 100))).toThrow(new TypeError("trimesh: the level is cut short"));
    const newer = bytes.slice();
    newer[4] = 2;
    expect(() => trimesh(newer)).toThrow(new TypeError("trimesh: the level is in format 2, which this @irtio/physics doesn't read; update @irtio/physics to the CLI's version"));
    const flagged = bytes.slice();
    flagged[7] = 0x80;
    expect(() => trimesh(flagged)).toThrow(new TypeError("trimesh: the level has flags 32768, which format 1 doesn't have; bake it again"));
    const empty = bytes.slice(0, 20);
    new DataView(empty.buffer).setUint32(12, 0, true);
    expect(() => trimesh(empty)).toThrow(new TypeError("trimesh: the level has no triangles; bake it from a glTF with a mesh"));
    const huge = bytes.slice();
    new DataView(huge.buffer).setUint32(8, 0xffffffff, true);
    expect(() => trimesh(huge)).toThrow(new TypeError("trimesh: the level is cut short"));
    const nan = bytes.slice();
    new DataView(nan.buffer).setFloat32(20, Number.NaN, true);
    expect(() => trimesh(nan)).toThrow(new TypeError("trimesh: the level's vertex 0 isn't a finite position"));
    expect(() => trimesh(new Float32Array(8) as unknown as Uint8Array)).toThrow(new TypeError("trimesh: pass the level's bytes, a Uint8Array or an ArrayBuffer"));
  });

  it("slides a box across a floor of many triangles without catching on their edges", async () => {
    const floor = trimesh(await bake(tiledGlb(40, 0.5)));
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = 1 / 30;
    world.createCollider(floor.collider().setFriction(0));
    const crate = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(1.13, 0.3, 10.07).setLinvel(6, 0, 0.9));
    world.createCollider(RAPIER.ColliderDesc.cuboid(0.3, 0.3, 0.3).setFriction(0), crate);
    let bump = 0;
    for (let i = 0; i < 80; i++) {
      world.step();
      if (i > 10) bump = Math.max(bump, Math.abs(crate.linvel().y));
    }
    // Without Rapier's internal edge fix, the crate hops off the seams at up to 2 m/s.
    expect(bump).toBeLessThan(0.01);
    expect(crate.translation().x).toBeGreaterThan(8);
    world.free();
  });
});
