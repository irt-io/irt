---
title: Physics
description: Rigid bodies and characters with Rapier 2D or 3D, stepped by the room and predicted on the client.
section: Room API
order: 11
---

`@irtio/physics` runs [Rapier](https://rapier.rs) as a
[stepper](/docs/client/guides/prediction#writing-the-stepper): the room steps a Rapier
world each tick and writes each body's pose into its entity's fields,
and the client runs the same stepper to predict the local player. The
entity fields are the synced state. The Rapier world is a cache the
stepper rebuilds from them, or restores from room state on wake.

Install the package and the one engine your game uses:

```sh
npm install @irtio/physics @dimforge/rapier2d-compat@0.21.0   # or @dimforge/rapier3d-compat@0.21.0
```

The package takes exactly that version of Rapier as a peer dependency:
another version fails to install, or leaves the package running on a
Rapier it wasn't built for.

A page with no build step, such as the one `irt init` writes, gets the
stepper from irt.io, as it gets the client. Add it to the page's import
map:

```html
<script type="importmap">
  {
    "imports": {
      "@irtio/client": "https://irt.io/client/5.js",
      "@irtio/physics/rapier2d": "https://irt.io/physics/5/rapier2d.js"
    }
  }
</script>
```

The module the room and the page share then imports
`@irtio/physics/rapier2d` in both places: the room from npm, which
`irt build` bundles, and the page from irt.io. Write it as JavaScript in
the site's directory, and import `defineSchema()` and `entity()` from
`@irtio/client`, which the page can load, rather than `@irtio/room`.
For 3D, map `@irtio/physics/rapier3d` to
`https://irt.io/physics/5/rapier3d.js`. `irt init --template physics`
scaffolds a project wired this way, with a predicted character.

`physics/5/` is the latest 5.x version, as `client/5.js` is. To keep
the page's Rapier exactly the room's after a release, so prediction
steps the same engine, load the exact version `npm ls @irtio/physics`
shows, such as `https://irt.io/physics/5.5.0/rapier2d.js`, which never
changes.

Import `@irtio/physics/rapier2d` or `@irtio/physics/rapier3d`. Each loads
only its own engine, and games that don't import either ship none of it.
Rapier is compiled to WebAssembly and inlined in the package, so it works
in any bundler and in the room host with no setup, but it adds over a
megabyte, gzipped, to a client that imports it. The import finishes
loading Rapier before your code runs, with a top-level `await`, so a
bundler must target ES2022 or later: in Vite, `build.target: "es2022"`,
as the [Vite and SvelteKit](/docs/hosting/vite) page shows.

A page built with a bundler, such as Vite, imports it from npm like any
package; see [Sites](/docs/hosting/sites#adding-a-site). Room code
needs nothing more: `irt build` bundles it with its dependencies.

## Bodies

`physics({ gravity, bodies })` returns a stepper. Each `body(kind, ...)`
gives entities of a kind a body, posed by fields with fixed names; a 3D
rotation is the `quat` field that `body()`'s `rotation` option names:

| | 2D | 3D |
|---|---|---|
| Position, required | `x`, `y` | `x`, `y`, `z` |
| Rotation | `angle` | a `quat` field, such as `q` with `rotation: "q"` |
| Velocity, dynamic bodies only | `vx`, `vy` | `vx`, `vy`, `vz` |
| Angular velocity, dynamic bodies only | `spin` | `wx`, `wy`, `wz` |

```ts nocheck
const Crate = entity("crate", { x: "f32", y: "f32", z: "f32", q: "quat" });

body(Crate, { type: "dynamic", rotation: "q", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5) });
```

The 2D `angle` must be an `angle` field, so `interpolate()` turns it the
short way round, as it does a `quat`; the other fields must be `f32` or
`f64`. A kind with no `rotation` option can instead hold a 3D rotation
in four `f32` fields `qx`, `qy`, `qz`, `qw`, which step the same, but
`interpolate()` blends those one by one, which can turn the long way. A
kind without rotation fields gets a body that doesn't rotate. A dynamic body's velocity is kept in the
Rapier world and saved with it, so declare velocity fields only when
clients need them, such as to predict a dynamic body; they add bytes to
every state update while the body moves. On other body types those
names are free for game state, such as a character's vertical speed.

Body types:

- `dynamic`: moved by gravity, collisions, forces and impulses
- `fixed`: never moves; walls, floors and terrain
- `kinematic`: moved only by your `control`, with
  `body.setNextKinematicTranslation()`; moving platforms. One with no
  `player` runs `control` on the client too, so a predicted character
  rides it on its own timeline; see
  [Riding moving platforms](#riding-moving-platforms)
- `character`: a kinematic body moved by Rapier's character controller
  through `move()`, which slides along walls and slopes and says whether
  it ends on the ground

`colliders(entity)` returns the shapes attached to an entity's body,
made when the body is. A shape that changes, such as a voxel chunk's,
needs a `shapeKey`; see [Shapes that change](#shapes-that-change).
`body(desc, entity)` adjusts the body before it's made: damping, CCD,
gravity scale.

## 2D example

In this platform game, crates fall and stack on a platform while each
player's hero runs and jumps. The schema and stepper are shared by the
room and the client:

```ts
// shared.ts
import { defineSchema, entity } from "@irtio/room";
import { body, physics, RAPIER } from "@irtio/physics/rapier2d";

export const Crate = entity("crate", { x: "f32", y: "f32", angle: "angle" });
export const Platform = entity("platform", { x: "f32", y: "f32", w: "f32", h: "f32" });
export const Hero = entity("hero", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool" });
export const schema = defineSchema({ entities: [Crate, Platform, Hero] });

export interface Input {
  dx: number;
  jump: boolean;
}

export const stepper = physics<Input>({
  gravity: { x: 0, y: -20 },
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || Math.abs(i.dx) > 1 || typeof i.jump !== "boolean") {
      throw new TypeError("input is { dx, jump }");
    }
    return { dx: i.dx, jump: i.jump };
  },
  bodies: [
    body(Crate, { type: "dynamic", colliders: () => RAPIER.ColliderDesc.cuboid(0.5, 0.5) }),
    body(Platform, { type: "fixed", colliders: (p) => RAPIER.ColliderDesc.cuboid(p.w / 2, p.h / 2) }),
    body(Hero, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
      player: (h) => h.owner,
      character: (c) => c.enableSnapToGround(0.1),
      control({ entity: hero, move }, input, dt) {
        // No input is a player standing still, and gravity applies either way
        hero.vy = input?.jump && hero.grounded ? 9 : hero.vy - 20 * dt;
        hero.grounded = move((input?.dx ?? 0) * 6 * dt, hero.vy * dt);
        if (hero.grounded && hero.vy < 0) hero.vy = 0;
      },
    }),
  ],
});
```

The room builds the level and gives each player a hero:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Crate, Hero, Platform, schema, stepper } from "./shared.js";

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onCreate({ room }) {
    room.entities.create(Platform, { x: 0, y: -0.5, w: 60, h: 1 });
    for (let i = 0; i < 5; i++) room.entities.create(Crate, { x: 8, y: 1 + i * 1.2 });
  },
  onJoin(conn, { room }) {
    conn.data.hero = [...room.entities.all(Hero)].find((e) => e.owner === conn.player) ?? room.entities.create(Hero, { owner: conn.player, x: 0, y: 1 });
  },
  onPlayerLeave(player, { room }) {
    for (const e of room.entities.all(Hero)) if (e.owner === player) room.entities.delete(e);
  },
});
```

The client predicts its own hero and interpolates the rest:

```ts
// client.ts
import { connect } from "@irtio/client";
import { Crate, Hero, type Input, schema, stepper } from "./shared.js";

const room = await connect("https://rooms.irt.io/my-game/yard-1", { schema });

const keys = new Set<string>();
// A tap released between two samples is never held at one, so presses wait for the next sample.
const pressed = new Set<string>();
addEventListener("keydown", (e) => {
  keys.add(e.key);
  pressed.add(e.key);
});
addEventListener("keyup", (e) => keys.delete(e.key));
const held = (key: string) => keys.has(key) || pressed.has(key);

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Hero)].find((h) => h.owner === r.player),
  sample: (): Input => {
    const input: Input = {
      dx: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0),
      jump: held(" "),
    };
    pressed.clear();
    return input;
  },
});
const heroes = room.interpolate(Hero, ["x", "y"]);
const crates = room.interpolate(Crate, ["x", "y", "angle"]);

function frame() {
  const local = me.render(["x", "y"]);
  for (const h of room.entities.all(Hero)) {
    const at = h.owner === room.player ? local : heroes.get(h);
    console.log("hero", h.owner, at.x, at.y);
  }
  for (const c of room.entities.all(Crate)) {
    const at = crates.get(c);
    console.log("crate", c.id, at.x, at.y, at.angle);
  }
  requestAnimationFrame(frame);
}
frame();
```

A test checks that the crates stack and that the hero's prediction
agrees with the room:

```ts
// physics.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Crate, Hero, stepper } from "./shared.js";

test("crates fall and stack, and the hero's prediction agrees with the room", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  let jumps = 0;
  const me = alice.predict(stepper, {
    find: (r) => [...r.entities.all(Hero)].find((h) => h.owner === r.player),
    sample: () => ({ dx: 0, jump: jumps++ < 3 }),
  });
  await t.host.tick(150);

  const ys = [...t.live.entities.all(Crate)].map((c) => c.y).sort((a, b) => a - b);
  expect(ys[0]).toBeCloseTo(0.5, 1);
  expect(ys[4]).toBeCloseTo(4.5, 0);
  expect(me.mispredictions).toBe(0);
  expect(me.settled).toBe(true);
});
```

## How a tick runs

Each tick, on the room, the stepper:

1. Makes a body for each new entity of a declared kind, removes the
   bodies of deleted ones, and moves each body whose fields were written
   by something else, such as `onJoin()` or `onTick()`. Writing `x` in room
   code teleports the body; that's how to respawn or place something.
   It updates the colliders of each body whose `shapeKey` changed.
2. Runs `control` for each body of a kind that has one, with its player's
   input for the tick. `input` is undefined when the player sent none or
   the kind has no `player`.
3. Steps the Rapier world, unless every body sleeps and nothing was
   moved, made or reshaped, so a settled pile of crates costs a check of
   each body's sleep state per tick, about 30 to 50 ns a body, instead
   of a step. A body that room code wakes counts as awake: pass `true`
   for `wakeUp` when applying an impulse or force or setting a velocity
   from `onTick()` or a call, as a pool cue does. Without it, a sleeping
   body stays asleep, as in Rapier. Before `@irtio/physics` 5.6, a wake
   from room code is ignored while every body sleeps, so a build needs
   5.6 for it.
   Then it clears every force added with `addForce()` since the last
   step, so a force acts in one step, whether `control` or `onTick()`
   added it.
4. Writes the pose, and the velocity fields if declared, of every body
   that moved into its entity. Writing a field its current value records
   nothing, so sleeping bodies send nothing.

`onTick()` runs after the stepper, so it sees this tick's poses. For ray
casts and other queries, `stepper.rapierWorld(room.entities)` returns
the room's Rapier world. `stepper.entityOf(room.entities, hit.collider)`
says which entity a ray hit, and `stepper.bodyOf(room.entities, entity)`
returns an entity's body. A body is made again when, for example, its
entity leaves a client's view and comes back, so look it up each time
rather than keeping it. To check a shot against where the shooter saw
its target, cast against rewound poses with `castRay()`; see
[Lag compensation](/docs/room/guides/lag-compensation#with-physics).

## Game rules in the step

Rules that follow from movement, such as picking up a star, a hit or a
score, show a round trip late when `onTick()` applies them, since the
client doesn't predict `onTick()`. Put them in the step to predict
them. A body's `control` can't apply them: it gets its own entity and
the Rapier world, but not the room's entities, so it can't delete a
star, emit an event or write another entity.

`physics()` returns an ordinary stepper object, so make one of your own
that spreads it and replaces `step()` with one that runs the physics
step first and then the rules. The room and the client both run it:

```ts
// stars.ts
import { defineSchema, entity } from "@irtio/room";
import { body, physics, type PhysicsStepper, RAPIER } from "@irtio/physics/rapier2d";

export const Ground = entity("ground", { x: "f32", y: "f32" });
export const Star = entity("star", { x: "f32", y: "f32" });
export const Dude = entity("dude", { owner: "string", x: "f32", y: "f32", vy: "f32", grounded: "bool", score: "u16" });
export const schema = defineSchema({ entities: [Ground, Star, Dude] });

export interface Input {
  dx: number;
  jump: boolean;
}

const bodies = physics<Input>({
  gravity: { x: 0, y: -20 },
  bodies: [
    body(Ground, { type: "fixed", colliders: () => RAPIER.ColliderDesc.cuboid(30, 0.5) }),
    body(Dude, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.3, 0.4),
      player: (d) => d.owner,
      control({ entity: dude, move }, input, dt) {
        dude.vy = input?.jump && dude.grounded ? 9 : dude.vy - 20 * dt;
        dude.grounded = move((input?.dx ?? 0) * 6 * dt, dude.vy * dt);
        if (dude.grounded && dude.vy < 0) dude.vy = 0;
      },
    }),
  ],
});

export const stepper: PhysicsStepper<Input> = {
  ...bodies,
  step(world, inputs, dt, tick) {
    bodies.step(world, inputs, dt, tick);
    // Stars have no body, so a pickup is a distance check against this tick's poses
    for (const star of [...world.all(Star)]) {
      const dude = [...world.all(Dude)].find((d) => Math.hypot(star.x - d.x, star.y - d.y) < 0.8);
      if (!dude) continue;
      world.delete(star);
      dude.score += 1;
    }
  },
};
```

Pass this `stepper` to `defineRoom()` and to `room.predict()`. Spreading
keeps the physics stepper's other members, which the room, the client
and `@irtio/testing` call when a stepper has them: `parseInput()`,
`save()`, `load()` and `release()`; `touching()`, `disturbed()` and
`attached()`, which build the
[prediction bubble](/docs/client/guides/prediction#prediction-bubble);
`status()`, which `<irt-drift>` shows; and `rapierWorld()`, `bodyOf()`
and `entityOf()` for queries. Each keeps its state per `world`, so the
copy and the original share it.

The rules see the poses this tick's physics step wrote, as `onTick()`
does. What they write follows the order in
[How a tick runs](#how-a-tick-runs): a pose field written by a rule,
such as a respawn's, moves the body at the start of the next step, and
an entity a rule deletes loses its body then. On the client, a
deletion hides the entity until the next replay, as any step's does;
see [Predicted spawns](/docs/client/guides/prediction#predicted-spawns).
For an effect to play once, such as a pickup sound, emit an event; see
[Predicted events](/docs/client/guides/prediction#predicted-events).

A test checks that the star is picked up on the room, and that the
prediction made the same pickup:

```ts
// stars.test.ts
import { defineRoom } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import { Dude, Ground, schema, Star, stepper } from "./stars.js";

const yard = defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onCreate({ room }) {
    room.entities.create(Ground, { y: -0.5 });
    room.entities.create(Star, { x: 3, y: 0.7 });
  },
  onJoin(conn, { room }) {
    room.entities.create(Dude, { owner: conn.player, y: 1 });
  },
});

test("a dude runs into a star and scores, as its prediction did", async () => {
  const t = testRoom(yard);
  const alice = await t.connect({ player: "alice" });
  const me = alice.predict(stepper, {
    find: (r) => [...r.entities.all(Dude)].find((d) => d.owner === r.player),
    sample: () => ({ dx: 1, jump: false }),
  });
  await t.host.tick(30);

  expect([...t.live.entities.all(Star)]).toHaveLength(0);
  expect([...t.live.entities.all(Dude)][0]!.score).toBe(1);
  expect(me.mispredictions).toBe(0);
});
```

## Shapes that change

Colliders are made from `colliders(entity)` when a body is made, and
changing the fields it reads changes nothing by itself. Give the kind a
`shapeKey`: a value that changes whenever `colliders` would return
different shapes, such as an edit count. Each tick, on the room and in
every client's prediction, the stepper compares it with the value the
colliders were made with, and when it differs it makes them again.
Bodies resting on the changed shape wake up, so a crate on a removed
block falls.

Making a collider again costs about as much as making it the first
time, roughly 0.4 ms for a 16 x 32 x 16 voxel chunk. Where an edit
changes little, `reshape` updates the colliders in place instead. It
gets the body's colliders, the entity, and `before`, a copy of the
entity's values when its colliders were last made or reshaped, so it
can find what changed. In this voxel world, each chunk's `rev` is its
shape key:

```ts
import { defineSchema, entity } from "@irtio/room";
import { body, physics, RAPIER } from "@irtio/physics/rapier3d";

const SIZE = 16;
// Blocks by x, then z, then y, one byte each; 0 is air.
export const Chunk = entity("chunk", { x: "f32", y: "f32", z: "f32", rev: "u32", blocks: "bytes" });
export const schema = defineSchema({ entities: [Chunk] });

const voxel = (i: number): [number, number, number] => [i % SIZE, Math.floor(i / (SIZE * SIZE)), Math.floor(i / SIZE) % SIZE];

function voxels(blocks: Uint8Array): RAPIER.ColliderDesc {
  const coords: number[] = [];
  for (let i = 0; i < blocks.length; i++) if (blocks[i]) coords.push(...voxel(i));
  return RAPIER.ColliderDesc.voxels(new Int32Array(coords), { x: 1, y: 1, z: 1 });
}

export const stepper = physics({
  gravity: { x: 0, y: -28, z: 0 },
  bodies: [
    body(Chunk, {
      type: "fixed",
      colliders: (c) => voxels(c.blocks),
      // The room adds 1 to rev with every edit to blocks.
      shapeKey: (c) => c.rev,
      reshape([collider], c, before) {
        const n = Math.max(c.blocks.length, before.blocks.length);
        for (let i = 0; i < n; i++) {
          const solid = (c.blocks[i] ?? 0) !== 0;
          if (solid !== ((before.blocks[i] ?? 0) !== 0)) collider!.setVoxel(...voxel(i), solid);
        }
      },
    }),
  ],
});
```

`reshape` mustn't add or remove colliders. Colliders restored from a
saved world are made again if their key isn't a number, string or
boolean, since what they were made from isn't known then.

Two costs come with changing shapes. With `reshape`, the stepper keeps a
copy of each body's entity, bytes fields included, from when its
colliders were made: about 2 MB for a world of 256 voxel chunks, on the
room and again in every client's prediction. And after a fixed body's
colliders are made or changed, the stepper takes a step of no time before
`control` runs, so the character controller sees the new shape that
tick. That step moves nothing, but it runs Rapier's contact solver, so a
predicted dynamic body already in contact can come out of it with a
slightly different velocity than the room's, and get a small
correction.

## Players: inputs and prediction

Drive players with inputs, as the [2D example](#2d-example) does:
`control` reads the player's input and moves a `character` with
`move()`, or pushes a `dynamic` body with
`body.applyImpulse()`. The room validates each input with `parseInput()`, and
the client predicts its own body with
[`room.predict()`](/docs/client/guides/prediction), so movement responds at once.

On the client the stepper keeps a Rapier world for the prediction:

- Each root of the prediction, the entities its `find` returns, gets its
  real body type and runs `control`. Return every body the player's
  input drives from `find`: one left out runs its `control` only on the
  room, and the stepper warns once in the console naming it.
- Every other body of a `dynamic` kind is a dynamic proxy. It's posed
  where it would be at the tick being predicted: its last pose the
  client received, carried on at its velocity fields if its kind has
  them, or else at the velocity between its last two poses, and at rest
  when its last update didn't move it. In 2D its angle is extrapolated
  too; in 3D its rotation isn't, and it turns from there at its spin
  fields' rate. From there the steps carry it on, so
  it falls, bounces and takes hits as on the room, until the room's
  state arrives and the prediction replays, which poses it again.
  [`prediction.reckon()`](/docs/client/guides/prediction#reckoning-remote-entities)
  draws it from there. Give a dynamic kind `vx` and `vy` fields (and
  `vz` in 3D) so a proxy starts from the room's velocity.
- A dynamic body the room has asleep sleeps on the client too, the
  predicted body included: one whose pose the last update didn't change
  and whose velocity fields are 0. So the client steps only what moves:
  its own body, what that touches and what the room has moving. Contact
  with an awake body wakes a sleeping one, as on the room, and so does
  an update that moves it. In `control`, pass `true` for `wakeUp` when
  applying an impulse or force, or setting a velocity, so a sleeping
  predicted body moves as the room's does. A kind
  without velocity fields counts as asleep once its pose has been the
  same for 2 ticks, so a slow mover can sleep until the next update
  moves it.
- Every `dynamic` or `kinematic` body with no `player` runs `control`,
  as on the room, from the room's last state, with `input` undefined.
- In a room whose schema lists input fields in
  [`held`](/docs/room/defineschema), every other player's body runs
  `control` with that player's held input: the last input the room
  sent, assumed held until it sends another. A `dynamic` one is posed
  as a proxy first; a `character` or `kinematic` one is moved by its
  `control` as a root is, rather than posed where the room last had it.
  Draw those bodies with `prediction.reckon()`: `touching()` never names
  another player's body, so they never join the
  [bubble](/docs/client/guides/prediction#prediction-bubble) and
  `prediction.draw()` draws them interpolated. See
  [Predicting other players](/docs/client/guides/prediction#predicting-other-players).
- Every other `character` or `kinematic` body is a kinematic proxy at
  the pose the client last received, moved there over a step when a new
  one arrives, so the solver sees its velocity. Fixed bodies stay fixed.
- When the room's state arrives and the prediction replays, the
  predicted body is moved back to the room's pose first.
- `control` gets `tick`, the room tick being stepped, the same on the
  room and in a replay.
- A [predicted spawn](/docs/client/guides/prediction#predicted-spawns)
  of a body's kind gets a body from the step after it's created, as any
  entity does, and at resolution its body goes and the room's entity's
  comes. Each replay that makes it again inserts a body, so predicting
  many spawns of physics kinds a second is untested.

This is prediction of the local player against everything else, not
rollback of the whole world: the client steps other dynamic bodies only
from the room's last state to the tick being predicted, with no inputs
but its own and other players' held ones. Contact with other dynamic
bodies can differ from the room's: a rival's change of steering, a hit
on a third body, and pushing or landing on a body all show up as
mispredictions. Without `held`, other characters, and kinematic bodies
with a `player`, are where the client last saw them, a few ticks
behind, which costs little at walking speed. A predicted dynamic body
agrees exactly while it touches nothing, rotation included: after each
step the stepper rebuilds a body's rotation from its fields, as a replay
does. Around contacts, expect mispredictions: a few centimetres at a dynamic
body's impact with a wall, and up to tens of centimetres for a
character pushing a box across a long replay. Rapier's contact solver
starts each step from the impulses of the last one, which live in the
Rapier world, and a replay from the room's pose doesn't have the room's.
So a replay is exact for an ordinary stepper, but with physics it's
exact only away from contacts; [Accurate contacts](#accurate-contacts)
cuts most of the rest. Assert a
bound on mispredictions in such tests rather than `settled`. A predicted
`dynamic` body needs velocity fields, or the replay starts from a stale
velocity.

## Accurate contacts

`physics()` takes `contacts`: `"auto"` by default, `"accurate"` or
`"fast"`. It changes only how a client replays; the room ignores it.

```ts nocheck
const stepper = physics<Input>({
  gravity: { x: 0, y: 0 },
  contacts: "accurate",
  bodies: [/* ... */],
});
```

With `"accurate"`, the client keeps a copy of its prediction's Rapier world after the
step of the tick the room's next state update is for, and starts each
replay from that copy instead of from the world as its newest step left
it. The copy holds the client's contacts, impulses and sleep state at
the room's tick, so when the earlier prediction of that tick was right,
the replay runs what the room ran. When the state is for a tick with no
copy, as on the first replay or after an update was lost, the replay
carries on as with `"fast"`.

It costs a copy and a restore of the whole Rapier world for each
replay, about one per state update, fixed bodies included, so a level's
terrain counts as much as what moves. Each copy is memory for the
garbage collector to free. A world with no `dynamic` bodies keeps no
copy, so `"accurate"` costs it nothing extra.

`"auto"` is `"accurate"` until a copy is over 1 MB, or the
prediction's physics takes more than 15% of a core, the median of 5
seconds of play. From then on it's `"fast"` for the rest of the
prediction, and the client logs why with `console.info`. Each client
decides for itself, so a desktop keeps accurate contacts where a phone
or a large world falls back. `stepper.contactsIn(world)` says which a
prediction uses now.

Each restore replaces the prediction's Rapier world, so don't keep
Rapier objects from it across steps, such as the world, a body, a
collider or a character controller you made; look them up each step
with `bodyOf()` and `rapierWorld()`. A body's `userData` is kept.

### Choosing contacts for your game

Measured in a test room per kind of game at 30 ticks a second, the
measured player on a 100 ms round trip. A misprediction's size and the error drawn are in
body lengths: the error drawn is the largest distance `render()` drew
the predicted body from its prediction while smoothing a misprediction
away.

| Game | Scene | Mispredictions a minute, fast and accurate | Largest error drawn, fast and accurate | Physics a second, fast and accurate | Copy |
|---|---|---|---|---|---|
| Racing | 2D car, 1000 fixed boxes | 42 and 0 | 0 and 0 | 104 and 145 ms | 528 KB |
| Arena | 3D, 4 robots rolling into each other, 4 walls | 486 and 16 | 0.05 and 0.05 | 10 and 13 ms | 11 KB |
| Co-op physics | 3D, 300 fixed blocks, 300 crates, 6 players | 1114 and 966 | 0.01 and 0.008 | 134 and 207 ms | 759 KB |
| Shooter, light physics | 3D, 6 characters, 300 fixed blocks, 30 crates | 0 and 0 | 0 and 0 | 58 and 78 ms | 278 KB |
| Large world | 2D car, 5000 fixed boxes | 48 and 0 | 0 and 0 | 1040 and 2140 ms | 2.6 MB |

Times are from a desktop CPU shared with other work; a phone takes
about 3 to 5 times as long, an estimate rather than a measurement. With
`"auto"`, the arena and shooter scenes keep accurate contacts on that
desktop and the large world falls back for the size of its copy. The
co-op scene, at 21% of a core with accurate contacts, falls back for
the time its physics takes, and the racing scene, at about 15%, keeps
them or falls back depending on the device.

What to pass, by kind of game:

- **Arena games** with a few dynamic bodies colliding in a small world,
  such as bumper cars or ball robots: `"accurate"`. The copy is small,
  and it removes most mispredictions, 486 to 16 a minute above.
- **Racing and driving**: leave the default, `"auto"`. Against walls, accurate contacts
  remove the corrections of a car sliding along one, 19 to 0 a minute,
  and 166 to 2 at a 100 ms round trip, but a large track's copy costs a
  phone more than it can spare.
- **Co-op physics**, with many crates to push: the default, or `"fast"`
  to skip the 5 seconds of accurate contacts before it falls back. The
  mispredictions are millimetres, smoothed to under a hundredth of a
  body length, and accurate contacts cost about half as much physics
  again while removing few of them.
- **Platformers** with characters and kinematic platforms: leave the
  default. A world with no `dynamic` bodies keeps no copy.
- **Shooters** with characters and a few physics props: `"fast"`. A
  character moves by its controller, not the contact solver, and the
  scene above mispredicted 0 times either way.

Some mispredictions remain with `"accurate"`. Contact with other dynamic
bodies differs where the room's differ from what the client knows, such
as a rival's steering. They're smoothed by `render()`; pass it a
`snapDistance` of about 2 body lengths, past every misprediction a
contact made above, so that a respawn snaps while contacts still glide.

## Riding moving platforms

A platform is a `kinematic` body with no `player`, posed from `tick` in
its `control`. On the client it runs `control` too, so the predicted
character finds it where the room will have it. Rapier's character
controller doesn't carry what stands on a platform: before a
character's first `move()` each tick, the stepper clears kinematic
bodies' velocities, since the controller's own carry is a tick late,
happens only on some ticks, and after a replay depends on the run
before. Carry riders in `control`:

- List the platform's kind before the character's in `bodies`.
  `control` runs kind by kind in that order, so the character reads
  where the platform moves this tick.
- Move the character by its input first, against the platform where it
  is before the step, then add the platform's move to the result. A
  platform going down would otherwise stop a rider following it.
- Carry it by the platform it ends the move standing on, the tick it
  lands included. Otherwise a rising platform rises into a player who
  just landed.

```ts nocheck
const PX = 32;
const ledgeX = (l: { x0: number; span: number }, tick: number, dt: number) =>
  l.x0 + (l.span * (1 - Math.cos((2 * Math.PI * tick * dt) / 4))) / 2;

export const stepper = physics<PlayerInput>({
  gravity: { x: 0, y: 0 },
  bodies: [
    body(Ledge, {
      type: "kinematic",
      colliders: (l) => RAPIER.ColliderDesc.cuboid(l.w / 2, l.h / 2),
      control: ({ entity: l, body: b, tick }, _input, dt) => b.setNextKinematicTranslation({ x: ledgeX(l, tick, dt), y: l.y }),
    }),
    body(Player, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.25, 0.375),
      player: (p) => p.owner,
      character: (c) => c.setUp({ x: 0, y: -1 }),
      control({ entity: p, body: b, world, move }, input, dt) {
        // Set p.vx and p.vy from the input
        p.grounded = move(p.vx * dt, p.vy * dt);
        const to = b.nextTranslation();
        // What it stands on, cast from where it moved to
        const under = p.grounded ? standingOn(world, b, to) : undefined;
        const ledge = under?.parent();
        if (ledge?.isKinematic()) {
          const now = ledge.translation();
          const next = ledge.nextTranslation();
          b.setNextKinematicTranslation({ x: to.x + next.x - now.x, y: to.y + next.y - now.y });
        }
      },
    }),
  ],
});
```

A platform a player jumps up through is a collider `move()`'s `filter`
rejects while the character's feet are below its top. Rapier runs the
filter during its query, so find the colliders to pass through before
calling `move()`.

A rider on another player's screen needs the same drawing as on any
stepper; see
[Riding moving platforms](/docs/client/guides/prediction#riding-moving-platforms)
in the prediction guide.

## Holding and dragging

Two ways to hold an object fit two kinds of game. Attachment parents a
body to another, as an inventory item, a rider, a pet or a trailer is:
it follows exactly and collides with nothing. Dragging keeps the dragged
body dynamic, pulled by a spring in the holder's `control`, so it has
weight, swings and hits walls and other bodies, as in R.E.P.O.

### Attaching a body

A `dynamic` body's `attach` names the entity it follows and its offset
from that entity's position, read from the body's own fields each step:

```ts nocheck
const Lantern = entity("lantern", { x: "f32", y: "f32", z: "f32", q: "quat", vx: "f32", vy: "f32", vz: "f32", wornBy: "u32" });

body(Lantern, {
  type: "dynamic",
  rotation: "q",
  colliders: () => RAPIER.ColliderDesc.cuboid(0.1, 0.2, 0.1),
  attach: (l) => (l.wornBy ? { to: l.wornBy, offset: [0.3, 0.9, 0] } : undefined),
});
```

While attached, the body is kinematic with its colliders off, posed
after each step from its parent: the offset turns with the parent's
rotation, and the body takes that rotation. Its velocity fields are the
parent's move. Set `wornBy` in the step, from the input, and the room
and the prediction pick it up and drop it at the same tick. Set it to
0 to let go: the body is dynamic again at the velocity it was carried
at, so a running player drops a lantern that flies on. A parent that's
deleted, or leaves the client's view, lets go too. Chains work, a
lantern on a pet on a player, and an attached body sleeps with its
parent.

### Dragging with a spring

A drag is a pull in the holder's `control`, toward a point the input
aims at. The grab, what the holder drags, is game state in a field such
as `dragging`, which `control` writes; the aim stays in the input. List
the input fields the pull reads in the schema's
`held`, so other players' clients run the
holder's `control` with them and predict the pull too.

`bodyOf()` gives the dragged item's body, and an impulse of a spring force
times `dt` pulls it toward a point in front of the holder, damped by
its velocity:

```ts nocheck
const Player = entity("player", { owner: "string", x: "f32", y: "f32", z: "f32", dragging: "u32" });
const Hands = entity("hands", { moveX: "f32", moveZ: "f32", aimX: "f32", aimZ: "f32", hold: "bool", jump: "bool" });

// jump is a one-shot, so it isn't held
const schema = defineSchema({ entities: [Player, Crate], input: Hands, held: ["moveX", "moveZ", "aimX", "aimZ", "hold"] });

body(Player, {
  type: "dynamic",
  colliders: () => RAPIER.ColliderDesc.ball(0.5),
  player: (p) => p.owner,
  control({ entity: p, body, bodyOf }, input, dt) {
    if (!input) return;
    body.applyImpulse({ x: input.moveX * 4 * dt, y: 0, z: input.moveZ * 4 * dt }, true);
    if (!input.hold) p.dragging = 0;
    // Picking an item up: see Making grabs robust
    const item = p.dragging ? bodyOf(p.dragging) : undefined;
    if (!item) return;
    const hand = body.translation();
    const at = item.translation();
    const v = item.linvel();
    const to = { x: hand.x + input.aimX * 1.6, y: hand.y + 0.6, z: hand.z + input.aimZ * 1.6 };
    const pull = (d: number, speed: number) => (d * 60 - speed * 12) * item.mass() * dt;
    item.applyImpulse({ x: pull(to.x - at.x, v.x), y: pull(to.y - at.y, v.y), z: pull(to.z - at.z, v.z) }, true);
  },
});
```

Read where the holder is from `body`, not from its `x` fields: on a
client, another player's body is where the client steps it this tick,
and its fields are where the room last sent it.

The local player's pull is predicted like its own movement. The dragged
item is in the [prediction bubble](/docs/client/guides/prediction#prediction-bubble)
from the first tick of the drag, since the stepper counts a body a
root's `control` pushes or pulls as touched. Draw the item's kind with
`prediction.draw()`, so the item in hand is on the player's timeline
and the rest are on the room's.

Another player's pull is predicted too, held steady: each client runs
that player's `control` with the held input it last received and the
`dragging` field the room last sent. An aim that turns, a grab and a
release reach the client a latency late, so an item two players drag
is drawn a little off while the other player turns. Another player's
pull doesn't count as touching, so an item only another player drags
isn't in the bubble.

In a room without `held`, other players' clients don't run this
player's `control`, so they don't predict the pull, and an item two
players drag is drawn far off. The stepper warns once in the console
when a root's `control` pushes or pulls another body for 15 ticks
running in such a room.

Measured in a co-op scene with a 100 ms round trip and accurate
contacts, a crate one player drags is drawn within 0.005 mm of the room
at p95, against 1.3 to 2 m for an interpolated crate.

Some rules for a pull:

- **Hold only what lasts.** A spring, a tractor beam or a magnet pulls
  every tick, from held fields. Leave a one-off push, such as a kick or
  an explosion, to a field that isn't in `held`: held, it would be
  applied again on every tick another client predicts.
- **Wake what it pulls.** Pass `true` as the wake-up argument of
  `applyImpulse()` or `addForce()`: an item asleep on the floor stays
  asleep otherwise, on the room and on every client.
- **A force lasts one step.** A force from `addForce()` acts in one
  step, as an impulse does, so add it every tick.
- **Out of view, nothing is pulled.** A holder or an item outside a
  client's view has no body there, so `bodyOf()` returns `undefined`;
  check it.

`control` runs kind by kind in the order of `bodies`, and by entity ID
within a kind, the same on the room and every client: with two players
on one item, the second spring reads the velocity the first one's
impulse left.

### Making grabs robust

A grab mispredicts when the room and the client decide it differently,
so decide it in the step, from what both sides have:

- Pick what to grab from the input and the world, such as the nearest
  item along the aim the input carries, never from the client's camera
  or cursor directly, which the room doesn't have.
- Write the holder's `dragging` or the item's `wornBy` in `control` or
  the step, so a replay grabs at the same tick as the room.
- Break a drag in the step too, such as when the item is more than a
  few metres from the hand, so a snagged item lets go on both sides.
- Run [`checkDeterminism()`](/docs/tools/testing#determinism-check): it
  compares every attached body, and every body only the roots pulled
  that touched nothing else, with the room's exactly, so a grab rule
  that reads something only the client has fails there.

## Ownership instead of inputs

A kind can declare a [writable field](/docs/room/guides/ownership), such as
a thrust or an aim angle, and `control` can read it from `entity` instead
of reading `input`. It works, and the room applies owner writes before
the stepper, but it isn't tied to ticks the way inputs are, so the client
can't replay it exactly. Use inputs for movement, and writable fields for
values the body only follows, such as where a turret points. Pose fields
can't be writable; `physics` throws if one is.

## Turns resolved by physics

In pool, golf or artillery, a player takes their time over a shot, and
then physics settles it in a few seconds with no one touching anything.
A room with ticks and the `physics()` stepper can play the shot: it
sends each moving body's pose in every tick's state update while the
balls roll. But the shot and the table decide everything that happens,
so the room can send the shot instead and have every client simulate it:

1. The shot's call simulates the whole shot at once, in a Rapier world
   of its own, to check it, count its steps and find where the balls
   stop. It keeps that result in room state that clients aren't sent.
2. It publishes the shot in room state as `{ ix, iy, at, steps }`: the
   cue ball's impulse, when the shot starts by
   [`room.now()`](/docs/room/room/now), and how many steps it rolls. It
   leaves the balls where they are.
3. Each client, a player who joins mid-shot included, replays the shot
   from the balls' positions and the record, timed with
   [`room.serverTime()`](/docs/client/room-client/servertime).
4. An alarm when the shot ends moves the balls to the kept result.

The room has no `tickRate`, so it runs nothing while a player aims, and
a shot costs two state updates, the record and the result, rather than
one for every tick it rolls. Without ticks, the `physics()` stepper,
`interpolate()` and `serverTick()` aren't available; this design needs
only Rapier itself. Use ticks instead when bodies move most of the time,
or players steer them while they move.

The table and the simulation are shared by the room and the client:

```ts
// table.ts
import { call, defineCalls, defineSchema, entity, json } from "@irtio/room";
import { RAPIER } from "@irtio/physics/rapier2d";

export type Pose = { n: number; x: number; y: number };
export type Shot = { ix: number; iy: number; at: number; steps: number };

export const Ball = entity("ball", { n: "u8", x: "f32", y: "f32" });
export const Table = entity("table", { shot: json<Shot>() });
// Where the rolling shot's balls stop, kept in room state but sent to nobody
export const Result = entity("result", { balls: json<Pose[]>([]) }, { hidden: true });
export const schema = defineSchema({
  state: Table,
  entities: [Ball, Result],
  calls: defineCalls({ shoot: call({ angle: "f64", power: "f64" }).returns<{ steps: number }>() }),
});

export const STEP_MS = 1000 / 60;
const MAX_STEPS = 1200;
const CUSHIONS: [number, number, number, number][] = [[0, 5.5, 10, 0.5], [0, -5.5, 10, 0.5], [10.5, 0, 0.5, 5], [-10.5, 0, 0.5, 5]];

/**
 * Plays a shot for `steps` steps, or until every ball stops, calling `frame` after each step;
 * returns where the balls end and the steps it took.
 */
export function simulate(balls: Iterable<Pose>, impulse: { ix: number; iy: number }, steps?: number, frame?: (balls: Pose[]) => void) {
  const world = new RAPIER.World({ x: 0, y: 0 });
  world.timestep = STEP_MS / 1000;
  for (const [x, y, hx, hy] of CUSHIONS) world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy).setTranslation(x, y).setRestitution(0.8));
  // Made in the same order on every side, so every side steps the same world
  const bodies = [...balls].sort((a, b) => a.n - b.n).map(({ n, x, y }) => {
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y).setLinearDamping(1).setCcdEnabled(true));
    world.createCollider(RAPIER.ColliderDesc.ball(0.5).setRestitution(0.95), body);
    return { n, body };
  });
  bodies.find((b) => b.n === 0)?.body.applyImpulse({ x: impulse.ix, y: impulse.iy }, true);
  const poses = () => bodies.map(({ n, body }) => ({ n, ...body.translation() }));
  const moving = () => bodies.some(({ body }) => Math.hypot(body.linvel().x, body.linvel().y) > 0.2);
  try {
    let step = 0;
    for (; step < (steps ?? MAX_STEPS) && (steps !== undefined || moving()); step++) {
      world.step();
      frame?.(poses());
    }
    return { balls: poses(), steps: step };
  } finally {
    // A world made outside the stepper is the game's to free
    world.free();
  }
}
```

The room simulates the shot in the call, keeps where the balls stop, and
commits it from an alarm named for the shot, which leaves the unnamed
alarm, or others, for a turn clock. The call takes the player's aim and
publishes the impulse it makes, so clients replay the room's numbers
rather than working out `Math.cos()` and `Math.sin()` for themselves:

```ts
// pool.ts
import { CallRejected, defineRoom } from "@irtio/room";
import { Ball, Result, schema, simulate, STEP_MS } from "./table.js";

// How far ahead a shot starts, so clients get the record before its first steps are due
const LEAD_MS = 100;

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.entities.create(Ball, { n: 0, x: -6, y: 0 });
    room.entities.create(Ball, { n: 1, x: 5, y: 0 });
    room.entities.create(Ball, { n: 2, x: 6, y: -0.6 });
    room.entities.create(Ball, { n: 3, x: 6, y: 0.6 });
  },
  calls: {
    shoot({ angle, power }, { room }) {
      if (room.state.shot) throw new CallRejected("the balls are still rolling");
      if (!(power > 0 && power <= 1)) throw new CallRejected("power is from 0 to 1");
      const impulse = { ix: Math.cos(angle) * power * 15, iy: Math.sin(angle) * power * 15 };
      const { balls, steps } = simulate(room.entities.all(Ball), impulse);
      room.entities.create(Result, { balls });
      const at = room.now() + LEAD_MS;
      room.state.shot = { ...impulse, at, steps };
      room.setAlarm(at + steps * STEP_MS, { name: "shot" });
      return { steps };
    },
  },
  onAlarm({ name }, { room }) {
    if (name !== "shot") return;
    for (const result of [...room.entities.all(Result)]) {
      const stopped = new Map(result.balls.map((b) => [b.n, b]));
      for (const ball of room.entities.all(Ball)) Object.assign(ball, stopped.get(ball.n));
      room.entities.delete(result);
    }
    room.state.shot = null;
  },
});
```

The result is room state, so it survives the room hibernating or its
room host restarting between the call and the alarm, and the alarm
commits what the call worked out even if a deploy changes the
simulation in between. Whose turn it is, pockets and the rules go in the
call and in `onAlarm()`, as in any turn-based room.

The client simulates each shot once, for exactly the record's `steps`,
keeping every step, and draws the step the room's clock has reached:

```ts
// pool-client.ts
import { connect } from "@irtio/client";
import { Ball, type Pose, schema, simulate, STEP_MS } from "./table.js";

const room = await connect("https://rooms.irt.io/my-game/table-1", { schema });
let replay: { at: number; steps: Pose[][] } | undefined;

function frame() {
  const shot = room.state.shot;
  if (shot && replay?.at !== shot.at) {
    const steps: Pose[][] = [];
    simulate(room.entities.all(Ball), shot, shot.steps, (balls) => steps.push(balls));
    replay = { at: shot.at, steps };
  }
  // Until serverTime() is known, as right after joining, and until the shot starts, the balls are drawn where they stand
  const now = room.serverTime();
  const step = shot && replay && now !== undefined ? replay.steps[Math.min(Math.floor((now - shot.at) / STEP_MS), replay.steps.length - 1)] : undefined;
  for (const ball of step ?? room.entities.all(Ball)) console.log(ball.n, ball.x, ball.y);
  requestAnimationFrame(frame);
}
frame();
```

The replay starts from the room's numbers: Rapier holds positions as
32-bit floats, so `f32` fields carry them exactly, and the record
carries the impulse the room applied. Given the same world, Rapier
normally steps it the same on the room and on every client, but
`@dimforge/rapier2d-compat` guarantees that only on one machine, not
across platforms. The room's commit is the result either way: a client
whose replay came out differently sees the balls move to where the room
left them when the alarm fires.

The call simulates the whole shot before it replies, and rooms share
their room host's CPU, so other rooms on the same room host wait while
it runs. A full-power shot on this table stops in about 250 steps, which
take 3 to 9 ms to simulate, but the first shot after a room host starts
takes about 60 ms while Rapier warms up, and every room on that room
host waits for it. Keep a shot's simulation short,
and cap its steps, as `simulate()` does at 20 seconds. A test shoots,
and checks the balls stay put until the alarm:

```ts
// pool.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import pool from "./pool.js";
import { Ball, STEP_MS } from "./table.js";

test("a shot rolls on clients and the room commits it when it ends", async () => {
  const t = testRoom(pool);
  const alice = await t.connect({ player: "alice" });
  const ball = (n: number) => [...t.live.entities.all(Ball)].find((b) => b.n === n)!;
  const { steps } = await t.settle(alice.client.calls.shoot({ angle: 0, power: 1 }));
  const shot = alice.client.state.shot!;
  expect(shot.steps).toBe(steps);
  expect(ball(1).x).toBe(5);
  await t.host.advance(shot.at - t.host.clock.wall() + steps * STEP_MS);
  expect(ball(1).x).toBeGreaterThan(5);
  expect(t.live.state.shot).toBe(null);
});
```

## Saving across hibernation

When the world has dynamic bodies, `save` returns it as bytes, which the
room state keeps; it runs on hibernate and at checkpoints, never per
tick. On wake, `load` restores the world, so bodies keep their
velocities, contacts and sleep state. Then it reconciles the world with
the entities, which are the truth: a body whose entity is gone is
removed, an entity with no body gets one, and a body whose entity's
fields differ, as after a crash restart from changes newer than the last
checkpoint, is moved to them.

A world without dynamic bodies, such as characters walking on fixed
terrain, keeps all its state in its entities, so `save` returns nothing
and `load` makes every body from its entity. That keeps colliders out of
room state, where a voxel chunk's takes about 4.5 KB, and costs the time
to make them on wake: about 100 ms for 256 voxel chunks of 16 x 32 x 16
on one core. A saved world includes the colliders of fixed bodies too,
so a voxel world with even one dynamic body saves them all; their shape
keys are saved with them, so a wake keeps the colliders whose key still
matches.

A restored world keeps the colliders of the build that saved it. A
build that changes a kind's shapes can drop the saved world in a
[migration](/docs/room/one-page#room-state-and-migrations), with
`stepper: undefined`, and the stepper rebuilds every body from its
entity, losing only velocities.

## Memory

Rapier's WebAssembly memory grows as worlds need it and never shrinks.
When a room hibernates or stops, the room host calls the stepper's
`release`, which frees the room's world for the next room to reuse, but
the room host keeps the memory of its busiest moment until it exits. A
room with thousands of bodies raises the memory of every room in its
room host for that room host's lifetime.

## 3D

The 3D entry is the same API with a third axis, and a rotation in a
`quat` field that `body()`'s `rotation` names:

```ts
// arena.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { body, physics, RAPIER } from "@irtio/physics/rapier3d";

export const Ball = entity("ball", { x: "f32", y: "f32", z: "f32", q: "quat" });
export const Floor = entity("floor", { x: "f32", y: "f32", z: "f32" });
export const Walker = entity("walker", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32" });

export const stepper = physics<{ dx: number; dz: number }>({
  gravity: { x: 0, y: -9.81, z: 0 },
  parseInput(raw) {
    const { dx, dz } = raw as { dx: unknown; dz: unknown };
    if (typeof dx !== "number" || typeof dz !== "number" || Math.hypot(dx, dz) > 1) throw new TypeError("input is { dx, dz }");
    return { dx, dz };
  },
  bodies: [
    body(Ball, {
      type: "dynamic",
      rotation: "q",
      colliders: () => RAPIER.ColliderDesc.ball(0.5).setRestitution(0.6),
      body: (desc) => desc.setLinearDamping(0.2),
    }),
    body(Floor, { type: "fixed", colliders: () => RAPIER.ColliderDesc.cuboid(50, 0.5, 50) }),
    body(Walker, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.5, 0.3),
      player: (w) => w.owner,
      control({ entity: w, move }, input, dt) {
        w.vy -= 9.81 * dt;
        if (move((input?.dx ?? 0) * 4 * dt, w.vy * dt, (input?.dz ?? 0) * 4 * dt) && w.vy < 0) w.vy = 0;
      },
    }),
  ],
});

export default defineRoom({
  schema: defineSchema({ entities: [Ball, Floor, Walker] }),
  tickRate: 30,
  stepper,
  onCreate({ room }) {
    room.entities.create(Floor, { y: -0.5 });
    for (let i = 0; i < 10; i++) room.entities.create(Ball, { x: i - 5, y: 3 + i });
  },
  onJoin(conn, { room }) {
    room.entities.create(Walker, { owner: conn.player, y: 1.5 });
  },
  onTick({ room }) {
    for (const b of room.entities.all(Ball)) {
      // Writing a pose teleports the body: balls that roll off the floor drop in again.
      if (b.y < -10) {
        b.x = 0;
        b.y = 5;
        b.z = 0;
      }
    }
  },
});
```

## Levels from a glTF

A 3D level built in an editor such as Blender becomes colliders without
writing them by hand. `irt physics bake` turns the level's glTF into a
compact collision file, room code imports the file, and
[`trimesh()`](/docs/room/physics-sdk#trimesh) makes a collider of its
mesh. The client loads the same file, so its prediction collides with
the same level.

### Baking the export

Export the level as glTF Binary (`.glb`), in metres, then bake it:

```sh
npx irt physics bake assets/arena.glb
```

```text
baked assets/arena.glb into assets/arena.bin: 1840 triangles from 5216, 1012 vertices, 3 points (spawn-red, spawn-blue, flag), 25.4 KB
```

The file holds one triangle mesh of every mesh in the scene, placed
where the editor put it, and a **point** for each empty node with a
name: no mesh, no children, not a camera or a light. Points mark
places the game needs, such as spawns and flags, with their position
and rotation. Normals, texture coordinates and materials are left out,
since collisions don't use them. Bake again after each export; `irt
build` bundles the `.bin` as it is.
[`irt physics bake`](/docs/tools/cli#irt-physics-bake-fileglb---out-filebin---simplify-metres)
lists what it refuses and why.

### Loading it in the room and on the client

The room and the client each load the file their own way, then make
the same stepper from it, so the stepper is a function of the level.
The level's `hash` is the body's `shapeKey`: a room that hibernated with
an earlier bake of the level wakes with its saved world, and without
the key it would keep that bake's mesh.

```ts
// level.ts
import { body, type Level, physics, RAPIER } from "@irtio/physics/rapier3d";
import { defineSchema, entity } from "@irtio/room";

export const Arena = entity("arena", { x: "f32", y: "f32", z: "f32" });
export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32" });
export const schema = defineSchema({ entities: [Arena, Runner] });

export function arenaPhysics(level: Level) {
  return physics<{ dx: number; dz: number }>({
    gravity: { x: 0, y: -9.81, z: 0 },
    parseInput(raw) {
      const { dx, dz } = raw as { dx: unknown; dz: unknown };
      if (typeof dx !== "number" || typeof dz !== "number" || Math.hypot(dx, dz) > 1) throw new TypeError("input is { dx, dz }");
      return { dx, dz };
    },
    bodies: [
      body(Arena, { type: "fixed", colliders: () => level.collider(), shapeKey: () => level.hash }),
      body(Runner, {
        type: "character",
        colliders: () => RAPIER.ColliderDesc.capsule(0.5, 0.3),
        player: (r) => r.owner,
        control({ entity: r, move }, input, dt) {
          r.vy -= 9.81 * dt;
          if (move((input?.dx ?? 0) * 4 * dt, r.vy * dt, (input?.dz ?? 0) * 4 * dt) && r.vy < 0) r.vy = 0;
        },
      }),
    ],
  });
}
```

Room code can't read files, so it imports the `.bin`, which
[`irt build`](/docs/hosting/builds#data-files-in-room-code) bundles as a
`Uint8Array`. TypeScript needs a declaration for the import:

```ts
// bin.d.ts
declare module "*.bin" {
  const bytes: Uint8Array;
  export default bytes;
}
```

The room reads the level once, when its module loads, so every room in
a room host shares the bytes. A missing point fails the build, which
loads the module, rather than a room:

```ts
// level-room.ts
import { trimesh } from "@irtio/physics/rapier3d";
import { defineRoom } from "@irtio/room";
import { Arena, arenaPhysics, Runner, schema } from "./level.js";
import arenaBytes from "./assets/arena.bin";

const level = trimesh(arenaBytes);
const spawn = level.points.get("spawn-red");
if (!spawn) throw new Error("arena.glb has no empty node named spawn-red");

export default defineRoom({
  schema,
  tickRate: 30,
  stepper: arenaPhysics(level),
  onCreate({ room }) {
    // At the origin, where the scene's coordinates put the mesh
    room.entities.create(Arena, {});
  },
  onJoin(conn, { room }) {
    room.entities.create(Runner, { owner: conn.player, x: spawn.x, y: spawn.y + 1, z: spawn.z });
  },
});
```

The client fetches the file rather than importing it, so it isn't
inlined into the page's script. Vite copies a file named with
`new URL(path, import.meta.url)` into the site and gives its address,
so with Vite the room and the client read the same
`assets/arena.bin`. A page with no build step fetches the file from the
site's directory, at the path its script names, such as
`web/assets/arena.bin` beside `web/level-client.js`, while room code
imports its own copy; bake the export once for each with `--out`.

```ts
// level-client.ts
import { connect } from "@irtio/client";
import { trimesh } from "@irtio/physics/rapier3d";
import { arenaPhysics, Runner, schema } from "./level.js";

const response = await fetch(new URL("./assets/arena.bin", import.meta.url));
if (!response.ok) throw new Error(`loading the arena failed with ${response.status}`);
const stepper = arenaPhysics(trimesh(await response.arrayBuffer()));

const room = await connect("https://rooms.irt.io/my-game/arena-1", { schema });
const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
  // Read the keys or a stick here
  sample: () => ({ dx: 0, dz: 0 }),
});
```

A client built from another export than the room's predicts against
the wrong walls and is corrected every tick, so ship the `.bin` with
the room code that uses it, as a [build](/docs/hosting/builds) does
with its site.

`collider()` sets Rapier's `FIX_INTERNAL_EDGES_TWO_SIDED`, so a body
sliding or rolling across a floor of many triangles doesn't catch on
the edges between them, from above or below.

### Keeping its size down

A baked level takes 12 bytes a vertex and 6 bytes a triangle, or 12
for a mesh of over 65,536 vertices, plus each point's name and 30
bytes. A level of 5000 triangles is about 60 KB. The mesh costs in four
places:

- **Room code.** The file is inlined into the room's module, a third
  larger as text, which counts toward the 50 MB limit on a build's room
  code. Each room host loads it once.
- **Client.** The browser downloads the file as it is, apart from the
  script, and caches it as the site's other files.
- **Room state.** Each room's Rapier world holds its own copy of the
  mesh, at about 140 bytes a triangle, over ten times the file. A
  world with `dynamic` bodies is saved into room state at hibernate and
  at checkpoints, mesh and all: 20,000 triangles add about 2.8 MB to
  every save, toward the room state limit of 8 MB for a `standard` room
  on [Limits](/docs/hosting/limits). A world with no `dynamic` bodies
  saves nothing and makes the collider again on wake, about 20 ms for
  20,000 triangles.
- **Accurate contacts.** Each copy that `"accurate"` contacts keeps
  holds the mesh too, so over about 7000 triangles a copy passes
  1 MB, and `"auto"` uses `"fast"`; see
  [Accurate contacts](#accurate-contacts).

Where the level has `dynamic` bodies, keep its collision mesh to a few
thousand triangles.

### Simplifying

Collisions need far fewer triangles than drawing does. Baking already
merges the vertices an exporter splits for normals and texture seams,
and removes triangles with no area. `--simplify` goes further: it
merges the vertices in each cell of a grid sized so that no vertex
moves more than the distance given, in metres, drops the triangles
that close up, and says how many it removed:

```sh
npx irt physics bake assets/arena.glb --simplify 0.05
```

Dense meshes, such as rocks, statues and curved walls, lose most of
their triangles, while flat floors and walls, which have few, lose
none. Detail narrower than the distance can go entirely: a post or a
railing thinner than it becomes a sheet or disappears, depending on
where the grid's cells fall, so check thin parts after simplifying.
When that isn't enough, model a low-detail copy of the level for
collisions in the editor, with the same empty nodes, export it as its
own `.glb` and bake that, keeping the detailed one for drawing.

### Testing with Vitest

Vitest doesn't load `.bin` imports the way `irt build` does. Give its
config a plugin that does, so the room's tests import the same file:

```ts
// vitest.config.ts
import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "bin-as-bytes",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".bin")) return undefined;
        return `export default Uint8Array.from(atob("${readFileSync(id).toString("base64")}"), (c) => c.charCodeAt(0));`;
      },
    },
  ],
});
```

## Common mistakes

- **Returning from `control` when `input` is undefined.** A tick with
  no input, as from an idle player or a hidden tab, is a player
  standing still, not a frozen one: a character whose `control`
  returns stops falling and hangs in the air. Treat a missing input as
  the idle one and apply gravity whatever the input.
- **Game rules in `onTick()`.** A pickup or a hit applied there shows
  a round trip late on the player's screen. Apply it in your own
  `step()` after the physics step; see
  [Game rules in the step](#game-rules-in-the-step).
- **Writable pose fields.** The stepper writes them every tick, so the
  owner would be corrected every tick; `physics` throws.
- **Spawning a character touching the ground.** Rapier's character
  controller can slip through a collider it starts exactly in contact
  with. Spawn characters a little above the ground.
- **Pressing a grounded character into the ground.** Pushed down by a
  tick of gravity, Rapier's character controller stops a capsule dead at
  some heights above level ground, and the character sticks. While it's
  grounded and not jumping, set its vertical speed to 0 and move it only
  sideways. Once it walks off an edge, `move()` no longer reports it
  grounded, and gravity applies from the next tick.
- **Changing a shape without a `shapeKey`.** Colliders are made once
  from `colliders`, so editing the fields it reads does nothing in
  Rapier, on the room or in prediction.
- **Keeping a body or collider across ticks.** Bodies are made again,
  as when an entity leaves a client's view and comes back, and an old
  handle then points at nothing. Look bodies up with `bodyOf()`.
- **Randomness or clocks in `control`.** As with any stepper, the client's
  replay then differs from the room.
- **Calling Rapier in `move()`'s filter.** Rapier runs it while its
  query holds the world, and a call back in breaks the world. Work out
  what to pass through before calling `move()`.
- **Relying on Rapier to carry a character on a platform.** The stepper
  clears kinematic bodies' velocities before characters move, so the
  controller's own carry never happens; carry riders in `control`.
- **Moving the predicted body in `onTick()`.** It teleports the body and
  makes a correction every tick; move it in `control`.
- **Holding by writing an item's pose in the step.** The client takes
  the written pose for the room's state and draws the item ahead of the
  hand. Attach it, or drag it with a force.
- **Pulling a dragged item without holding the aim.** Other players'
  clients run this player's `control` only with a held input, so in a
  room without `held` they don't predict the pull, and an item two
  players drag is a metre off. List the input fields the pull reads in
  the schema's `held`. The stepper warns once when a root's `control`
  pushes or pulls another body for half a second running in a room
  without `held`.
- **Pulling a dragged item in `onTick()`.** A push made through
  `rapierWorld()` there isn't predicted; pull in the holder's `control`.
- **Holding a one-off input.** A kick or a jump in `held` is applied
  again on every tick another client predicts; leave it out.
- **Expecting the client to simulate other characters without `held`.**
  Without held inputs, characters, and kinematic bodies with a
  `player`, are proxies at their last received pose; draw them with
  `room.interpolate()`. With `held`, they're moved by their `control`,
  and `prediction.reckon()` draws them. Dynamic bodies that move on
  their own, such as thrown or falling ones, can be drawn with
  `prediction.reckon()`.
