// Measures a voxel world like a block-building game's: 256 chunks of 16 x 32 x 16 blocks, each a
// fixed body with a voxel collider, and 6 idle players walking on them as predicted characters.
// It reports what creating, ticking, saving and waking the room cost, against the built
// packages:
//
//   npm run build && npm run bench:voxels -w packages/physics
//
// "room ms/tick" is the stepper on the room; "predictions ms/tick" is the same stepper in the 6
// clients' predictions together, replays included. "raw Rapier ms/tick" steps the same bodies
// and moves the same characters by hand, as a floor.
import { RAPIER as R, body, physics } from "@irtio/physics/rapier3d";
import type { Entity } from "@irtio/protocol";
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";

const CHUNK = 16;
const HEIGHT = 32;
const CHUNKS = 16;
const PLAYERS = 6;
const TICKS = 200;

const Chunk = entity("chunk", { x: "f32", y: "f32", z: "f32", rev: "u32", blocks: "bytes" });
const Player = entity("player", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32", grounded: "bool" });

const indexOf = (lx: number, y: number, lz: number) => lx + lz * CHUNK + y * CHUNK * CHUNK;
const surface = (x: number, z: number) => 6 + Math.floor(3 * Math.sin(x / 9) + 3 * Math.cos(z / 7));

function generate(cx: number, cz: number): Uint8Array {
  const blocks = new Uint8Array(CHUNK * CHUNK * HEIGHT);
  for (let lz = 0; lz < CHUNK; lz++) {
    for (let lx = 0; lx < CHUNK; lx++) {
      const h = surface(cx * CHUNK + lx, cz * CHUNK + lz);
      for (let y = 0; y <= h; y++) blocks[indexOf(lx, y, lz)] = 1;
    }
  }
  return blocks;
}

function voxelsOf(blocks: Uint8Array): R.ColliderDesc {
  const coords = new Int32Array(blocks.length * 3);
  let n = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i]) continue;
    coords[n++] = i % CHUNK;
    coords[n++] = Math.floor(i / (CHUNK * CHUNK));
    coords[n++] = Math.floor(i / CHUNK) % CHUNK;
  }
  return R.ColliderDesc.voxels(coords.subarray(0, n), { x: 1, y: 1, z: 1 });
}

function walk(p: { vy: number; grounded: boolean }, move: (dx: number, dy: number, dz: number) => boolean, dt: number): void {
  p.vy = Math.max(-40, p.vy - 28 * dt);
  p.grounded = move(0, p.vy * dt, 0);
  if (p.grounded && p.vy < 0) p.vy = 0;
}

const stepper = physics<{ still: true }>({
  gravity: { x: 0, y: -28, z: 0 },
  bodies: [
    body(Chunk, { type: "fixed", colliders: (c) => voxelsOf(c.blocks), shapeKey: (c) => c.rev }),
    body(Player, {
      type: "character",
      colliders: () => R.ColliderDesc.capsule(0.5, 0.3),
      player: (p) => p.owner,
      character: (c) => c.enableSnapToGround(0.2),
      control: ({ entity, move }, _input, dt) => walk(entity, move, dt),
    }),
  ],
});

const spawn = (i: number) => {
  const x = 120.5 + i * 3;
  const z = 127.9;
  return { x, y: surface(Math.floor(x), Math.floor(z)) + 1.9, z };
};

const room = defineRoom({
  schema: defineSchema({ entities: [Chunk, Player] }),
  tickRate: 20,
  stepper,
  onCreate({ room }) {
    for (let cz = 0; cz < CHUNKS; cz++) {
      for (let cx = 0; cx < CHUNKS; cx++) {
        room.entities.create(Chunk, { x: cx * CHUNK, z: cz * CHUNK, blocks: generate(cx, cz) }, { id: 2 + cx + cz * CHUNKS });
      }
    }
  },
  onJoin(conn, { room }) {
    room.entities.create(Player, { owner: conn.player, ...spawn(room.connections.size - 1) });
  },
});

function raw(): number {
  const w = new R.World({ x: 0, y: -28, z: 0 });
  w.timestep = 1 / 20;
  for (let cz = 0; cz < CHUNKS; cz++) {
    for (let cx = 0; cx < CHUNKS; cx++) {
      w.createCollider(voxelsOf(generate(cx, cz)), w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(cx * CHUNK, 0, cz * CHUNK)));
    }
  }
  const controller = w.createCharacterController(0.01);
  controller.enableSnapToGround(0.2);
  const players = Array.from({ length: PLAYERS }, (_, i) => {
    const at = spawn(i);
    const b = w.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(at.x, at.y, at.z).lockRotations());
    return { body: b, collider: w.createCollider(R.ColliderDesc.capsule(0.5, 0.3), b), vy: 0, grounded: false };
  });
  const tick = () => {
    for (const p of players) {
      walk(
        p,
        (dx, dy, dz) => {
          controller.computeColliderMovement(p.collider, { x: dx, y: dy, z: dz });
          const m = controller.computedMovement();
          const t = p.body.translation();
          p.body.setNextKinematicTranslation({ x: t.x + m.x, y: t.y + m.y, z: t.z + m.z });
          return controller.computedGrounded();
        },
        1 / 20,
      );
    }
    w.step();
  };
  for (let i = 0; i < 60; i++) tick();
  const start = performance.now();
  for (let i = 0; i < TICKS; i++) tick();
  const ms = (performance.now() - start) / TICKS;
  w.free();
  return ms;
}

const t = testRoom(room);
let start = performance.now();
await t.wake();
await t.host.tick();
const createMs = performance.now() - start;

const mine = (r: { player: string; entities: { all(k: typeof Player): Iterable<Entity<typeof Player>> } }) =>
  [...r.entities.all(Player)].find((e) => e.owner === r.player);
const predictions = [];
for (let i = 0; i < PLAYERS; i++) {
  const c = await t.connect({ player: `p${i}` });
  predictions.push(c.predict(stepper, { find: mine, sample: () => ({ still: true }) }));
}
await t.host.tick(60);

let roomMs = 0;
let predictionMs = 0;
const step = stepper.step;
stepper.step = (world, inputs, dt) => {
  const at = performance.now();
  step(world, inputs, dt);
  if (world === t.live.entities) roomMs += performance.now() - at;
  else predictionMs += performance.now() - at;
};
const ys = new Map<string, Set<number>>();
for (let i = 0; i < TICKS; i++) {
  await t.host.tick();
  for (const p of t.live.entities.all(Player)) ys.set(p.owner, (ys.get(p.owner) ?? new Set()).add(p.y));
}
stepper.step = step;

start = performance.now();
const saved = stepper.save!(t.live.entities);
const saveMs = performance.now() - start;
await t.hibernate();
const { base, log } = t.host.storage.load(t.host.project, t.id);
const stored = t.stored();
const blocks = stored.entities.reduce((n, e) => n + ((e.values as { blocks?: Uint8Array }).blocks?.length ?? 0), 0);
start = performance.now();
await t.wake();
await t.host.tick();
const wakeMs = performance.now() - start;

console.table({
  "create and first tick ms": +createMs.toFixed(1),
  "room ms/tick": +(roomMs / TICKS).toFixed(3),
  "predictions ms/tick": +(predictionMs / TICKS).toFixed(3),
  "raw Rapier ms/tick": +raw().toFixed(3),
  "most heights of an idle player": Math.max(...[...ys.values()].map((s) => s.size)),
  corrections: predictions.reduce((n, p) => n + p.corrections, 0),
  "save ms": +saveMs.toFixed(1),
  "stepper KB saved": +((saved instanceof Uint8Array ? saved.length : 0) / 1024).toFixed(1),
  "blocks KB": +(blocks / 1024).toFixed(1),
  "room state KB": +((base.length + log.reduce((n, l) => n + l.length, 0)) / 1024).toFixed(1),
  "wake and first tick ms": +wakeMs.toFixed(1),
});
