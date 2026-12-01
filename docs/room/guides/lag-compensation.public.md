---
title: Lag compensation
description: Check a shot against where the target was on the shooter's screen, by rewinding recent entity positions on the room.
section: Room API
order: 10
---

A player aims at what their screen shows, and that is the past: other
players are drawn with [interpolation](/docs/client/guides/prediction#predicting-on-the-client),
a little behind the room's clock, and the shot takes half a round trip
to reach the room. By the time the room sees the shot, the target has
moved on, so a check against where the target is now misses a shot that
was on target.

**Lag compensation** fixes this on the room. Each input carries the time of
the state the player was looking at, in ticks to 1/256 of a tick:
`connection.viewTick`. The room records where the entities you choose
were at each recent tick, and `room.rewind()` hands back those positions
at the view tick, between two recorded ticks where it falls between
them, to check the shot against. Messages and calls carry a view tick
too.

## Recording a history

`defineHistory(kind, fields)` declares which fields of a kind the room
records, and the room's `history` lists the declarations:

```ts nocheck
export const poses = defineHistory(Player, ["x", "y"]);

export default defineRoom({ schema, tickRate: 30, stepper, history: [poses] /* ... */ });
```

After each tick's state update, the room copies those fields of every
entity of the kind into a ring of recent ticks. Only `bool` and number
fields can be recorded. Record what a hit check reads, usually the
position and maybe a rotation, and not the rest: each field costs memory
for every entity of the kind. A rewind between ticks interpolates every
number field, integer types included, so record fields that move
continuously; a discrete number such as a team reads as 1.5 at the tick
it changes from 1 to 2, unless you round it.

`room.rewind(history, tick)` returns the entities as that tick's state
update sent them, as a `ReadonlyMap` from entity ID to a frozen object
holding `id` and the recorded fields:

- A tick with a fraction interpolates between the two recorded ticks
  either side, as `room.interpolate()` does on the client: number fields
  linearly, `angle` fields the short way round, and `bool` fields take
  the earlier tick's value. An entity recorded at only one of the two,
  because it was created or deleted between them, gives its values
  there.
- An entity created after `tick`, or deleted at or before it, is
  absent. An ID that was deleted and created again gives whichever
  entity had it at `tick`.
- A tick older than the oldest the room kept is clamped to the oldest.
- A tick the room hasn't recorded yet gives the entities as they are
  now. In `onTick()` that includes `room.tick` itself, since the tick is
  recorded once its state update goes out, and a fraction past the
  newest recorded tick interpolates toward the present.
- A history the room's `history` doesn't list throws.

## Checking a shot

The shot travels in the player's input, so the room knows which tick the
player was looking at when they fired. The stepper moves players, and
`onTick()`, which runs right after it, checks shots: `connection.input` is
the input applied this tick, after `parseInput()`, and `connection.viewTick`
is the time the player's client last drew remote entities at before
sending it. It has a fraction, so don't use it as a map key or compare
it with `===`.

A stepper can't rewind, and shouldn't decide hits. It also runs on the
client to predict the local player, and a client keeps no history of the
room; a hit is the room's call. Keep the shot in the input, ignore it in
the stepper, and handle it in `onTick()`.

The example is a top-down arena, where a shot is a ray from the
shooter that hits the first other player it passes within half a unit
of:

```ts
// shared.ts
import { defineHistory, defineSchema, defineStepper, entity } from "@irtio/room";

export const Player = entity("player", { owner: "string", x: "f32", y: "f32", hp: "u8" });
export const schema = defineSchema({ entities: [Player] });
export const poses = defineHistory(Player, ["x", "y"]);

export interface Input {
  dx: number;
  dy: number;
  /** The direction of a shot fired this tick. */
  fire?: { x: number; y: number };
}

const SPEED = 12;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const stepper = defineStepper<Input>({
  parseInput(raw) {
    const { dx, dy, fire } = raw as { dx?: unknown; dy?: unknown; fire?: { x?: unknown; y?: unknown } };
    if (!finite(dx) || !finite(dy) || Math.hypot(dx, dy) > 1.0001) throw new TypeError("input is { dx, dy, fire? }");
    if (fire === undefined) return { dx, dy };
    if (!finite(fire.x) || !finite(fire.y) || (fire.x === 0 && fire.y === 0)) throw new TypeError("fire is a direction { x, y }");
    return { dx, dy, fire: { x: fire.x, y: fire.y } };
  },
  step(world, inputs, dt) {
    for (const p of world.all(Player)) {
      const input = inputs.get(p.owner);
      if (!input) continue;
      p.x += input.dx * SPEED * dt;
      p.y += input.dy * SPEED * dt;
    }
  },
});
```

The room checks each shot against the positions the shooter saw:

```ts
// room.ts
import { defineRoom, type RoomEntity } from "@irtio/room";
import { type Input, Player, poses, schema, stepper } from "./shared.js";

const RADIUS = 0.5;
const RANGE = 40;
const SPAWNS = [
  { x: -8, y: 0 },
  { x: 0, y: 10 },
];

type Point = { x: number; y: number };

/** How far along the shot it passes within RADIUS of `p`, or undefined if it doesn't. */
function along(from: Point, dir: Point, p: Point): number | undefined {
  const len = Math.hypot(dir.x, dir.y);
  const t = ((p.x - from.x) * dir.x + (p.y - from.y) * dir.y) / len;
  if (t < 0 || t > RANGE) return undefined;
  const miss = Math.hypot(from.x + (dir.x / len) * t - p.x, from.y + (dir.y / len) * t - p.y);
  return miss <= RADIUS ? t : undefined;
}

export default defineRoom({
  tickRate: 20,
  schema,
  stepper,
  history: [poses],
  onJoin(conn, { room }) {
    const spawn = SPAWNS[(room.connections.size - 1) % SPAWNS.length]!;
    conn.data.player = [...room.entities.all(Player)].find((e) => e.owner === conn.player) ?? room.entities.create(Player, { owner: conn.player, ...spawn, hp: 100 });
  },
  onPlayerLeave(player, { room }) {
    for (const e of room.entities.all(Player)) if (e.owner === player) room.entities.delete(e);
  },
  onTick({ room }) {
    for (const conn of room.connections.values()) {
      const fire = (conn.input as Input | undefined)?.fire;
      const shooter: RoomEntity<typeof Player> = conn.data.player;
      if (!fire) continue;
      // The shot leaves from where the shooter is now, and hits others where the shooter saw them.
      let nearest: { id: number; t: number } | undefined;
      for (const target of room.rewind(poses, conn.viewTick).values()) {
        if (target.id === shooter.id) continue;
        const t = along(shooter, fire, target);
        if (t !== undefined && (!nearest || t < nearest.t)) nearest = { id: target.id, t };
      }
      // The target may have left since the tick the shooter saw.
      const hit = nearest && (room.entities.get(nearest.id) as RoomEntity<typeof Player> | undefined);
      if (!hit) continue;
      hit.hp = Math.max(0, hit.hp - 25);
      room.broadcast({ type: "hit", shooter: conn.player, target: hit.owner });
    }
  },
});
```

The client draws other players with `room.interpolate()`, and each input
carries the time of the last frame it drew them at, so the view tick is
what was on screen when the player clicked. It fires toward a click:

```ts
// client.ts
import { connect } from "@irtio/client";
import { type Input, Player, schema, stepper } from "./shared.js";

const room = await connect("pit-1", { schema });
const UNIT = 32;

const keys = new Set<string>();
addEventListener("keydown", (e) => keys.add(e.key));
addEventListener("keyup", (e) => keys.delete(e.key));
let clicked: { x: number; y: number } | undefined;
addEventListener("pointerdown", (e) => (clicked = { x: e.clientX / UNIT, y: e.clientY / UNIT }));

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Player)].find((p) => p.owner === r.player),
  sample: (prediction): Input => {
    const input: Input = {
      dx: (keys.has("ArrowRight") ? 1 : 0) - (keys.has("ArrowLeft") ? 1 : 0),
      dy: (keys.has("ArrowDown") ? 1 : 0) - (keys.has("ArrowUp") ? 1 : 0),
    };
    const at = prediction.entity;
    if (clicked && at && (clicked.x !== at.x || clicked.y !== at.y)) input.fire = { x: clicked.x - at.x, y: clicked.y - at.y };
    clicked = undefined;
    return input;
  },
});
const others = room.interpolate(Player, ["x", "y"]);
room.addEventListener("message", (e) => console.log(e.data));

function frame() {
  const local = me.render(["x", "y"]);
  for (const p of room.entities.all(Player)) {
    const at = p.owner === room.player ? local : others.get(p);
    console.log(p.owner, p.hp, at.x * UNIT, at.y * UNIT);
  }
  requestAnimationFrame(frame);
}
frame();
```

The test has the target run past at 12 units a second, 0.6 a tick,
more than the hit radius, while the shooter clicks at the target's
leading and trailing edges as its client draws them, on frames at
several points within a tick. By the time the room checks each shot,
the target is more than a unit further on:

```ts
// arena.test.ts
import type { RoomClient } from "@irtio/client";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { type Input, Player, stepper } from "./shared.js";

/**
 * Clicks once on a frame `ms` into a tick, `offset` units along the target's path from where
 * that frame draws it; returns the target's hp.
 */
async function arena(offset: number, ms: number) {
  const t = testRoom(room);
  const target = await t.connect({ player: "target" });
  const shooter = await t.connect({ player: "shooter" });
  const drawn = shooter.client.interpolate(Player, ["x", "y"]);
  const find = (r: RoomClient) => [...r.entities.all(Player)].find((p) => p.owner === r.player);
  target.predict(stepper, { find, sample: () => ({ dx: 1, dy: 0 }) });
  let fire: Input["fire"];
  const me = shooter.predict(stepper, {
    find,
    sample: (): Input => {
      const input = { dx: 0, dy: 0, fire };
      fire = undefined;
      return input;
    },
  });
  await t.host.tick(20);
  await t.host.advance(ms);
  const other = [...shooter.client.entities.all(Player)].find((p) => p.owner === "target")!;
  const at = drawn.get(other);
  const from = me.render(["x", "y"]);
  fire = { x: at.x + offset - from.x, y: at.y - from.y };
  await t.host.tick(10);
  return [...t.live.entities.all(Player)].find((p) => p.owner === "target")!.hp;
}

const FRAMES = [0, 10, 20, 30, 40];

test("a shot at the target's edges where the shooter saw them hits, though it has moved on", async () => {
  for (const ms of FRAMES) for (const offset of [-0.4, 0.4]) expect(await arena(offset, ms)).toBe(75);
});

test("a shot that missed on the shooter's screen misses", async () => {
  for (const ms of FRAMES) for (const offset of [-0.7, 0.7]) expect(await arena(offset, ms)).toBe(100);
});
```

The shooter's own position is the present one: its client predicts it,
so the room's present position is what the shooter saw of itself.

## Shots in messages and calls

A game that acts on a click with a message or a call, such as one that
predicts nothing, gets the same view tick there: `onMessage()`'s context
has `viewTick`, and so does a call handler's, the time the
client last drew remote entities at when it sent the message or made the
call. It's clamped as an input's is, and it's `room.tick` for a message
from a client that sent none, so `room.rewind()` gives the present.

```ts nocheck
onMessage(message, { room, viewTick }) {
  const fire = (message as { fire?: Point }).fire;
  if (!fire) return;
  const targets = room.rewind(poses, viewTick);
  // Find the nearest hit, as in onTick()
},
calls: {
  fire(args, { room, connection, viewTick }) {
    const targets = room.rewind(poses, viewTick);
    // Find the nearest hit, as in onTick()
  },
},
```

`connection.viewTick` stays the last input's: a message doesn't change
it.

## With physics

A Rapier world holds the present, and rebuilding one for a past tick
costs too much for a hit check. `@irtio/physics` instead offers
`castRay(ray, maxToi, targets, shape)`, which casts a ray against
targets placed at their poses with Rapier shapes, with no world. Record
the pose fields in a history, rewind and cast against the result:

```ts
// soldiers.ts
import { defineHistory, defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";
import { body, castRay, physics, RAPIER } from "@irtio/physics/rapier3d";

const Soldier = entity("soldier", { owner: "string", x: "f32", y: "f32", z: "f32", vy: "f32" });
const poses = defineHistory(Soldier, ["x", "y", "z"]);
const capsule = new RAPIER.Capsule(0.5, 0.3);

type Input = { dx: number; dz: number; fire?: { x: number; y: number; z: number } };

const stepper = physics<Input>({
  gravity: { x: 0, y: -9.81, z: 0 },
  bodies: [
    body(Soldier, {
      type: "character",
      colliders: () => RAPIER.ColliderDesc.capsule(0.5, 0.3),
      player: (s) => s.owner,
      control({ entity: s, move }, input, dt) {
        s.vy -= 9.81 * dt;
        if (move((input?.dx ?? 0) * 6 * dt, s.vy * dt, (input?.dz ?? 0) * 6 * dt) && s.vy < 0) s.vy = 0;
      },
    }),
  ],
});

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Soldier] }),
  stepper,
  history: [poses],
  onJoin(conn, { room }) {
    conn.data.soldier = room.entities.create(Soldier, { owner: conn.player, y: 1 });
  },
  onTick({ room }) {
    for (const conn of room.connections.values()) {
      const fire = (conn.input as Input | undefined)?.fire;
      const me: RoomEntity<typeof Soldier> = conn.data.soldier;
      if (!fire) continue;
      const others = [...room.rewind(poses, conn.viewTick).values()].filter((s) => s.id !== me.id);
      const ray = new RAPIER.Ray({ x: me.x, y: me.y + 0.6, z: me.z }, fire);
      const hit = castRay(ray, 100, others, () => capsule);
      if (hit) room.broadcast({ type: "hit", target: hit.target.id, distance: hit.toi });
    }
  },
});
```

Walls and other fixed bodies don't move, so their present is their
past: to stop shots at walls, cast against the room's own world with
`stepper.rapierWorld(room.entities)!.castRay(ray, maxToi, true)` and
count a player hit only if it's nearer than the wall. In 2D, `castRay()`
takes poses of `x`, `y` and an optional `angle`, as the
[physics reference](/docs/room/physics-sdk#castray) shows.

## Reckoned targets

A client can draw things that move on their own, such as rockets, with
[`prediction.reckon()`](/docs/client/guides/prediction#reckoning-remote-entities)
instead of interpolation. That draws them where the room will have them
when the player's input arrives, on the player's own timeline, not in
the past, so `connection.viewTick` is the wrong time for them: rewinding
there would compensate twice and check the shot against where the
rocket was half a round trip and 4 ticks or more before the shooter saw
it.

Each input also carries when the client last drew reckoned entities,
which the room gives as `connection.reckonTick`: between two ticks
before the input's and the tick before, since reckoned entities are
drawn a tick behind the prediction's newest step, as the local player
is. For a few seconds after
[the lead](/docs/client/guides/prediction#the-lead) rises, the client
draws reckoned entities further back than that, easing
toward the new lead, and `reckonTick` is two ticks before the input's,
ahead of what was drawn by up to the rise. Record a history of the
reckoned kind and rewind it to `connection.reckonTick` in `onTick()`. The
room interpolates between its records of the two ticks before, which is
what the client drew. Without a history, checking against the
present stays close: it's what the shooter saw to within a tick of the
target's movement.

The example is a rocket range, where a shot is a vertical line at the
`x` the gunner clicked, and a rocket within half a unit of it is
destroyed:

```ts
// rockets.ts
import { type Connection, defineHistory, defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

export const Gunner = entity("gunner", { owner: "string" });
export const Rocket = entity("rocket", { x: "f32", vx: "f32" });
const schema = defineSchema({ entities: [Gunner, Rocket] });
export const flights = defineHistory(Rocket, ["x"]);

export interface Aim {
  fire?: number;
}

export const stepper = defineStepper<Aim>({
  parseInput(raw) {
    const fire = (raw as Aim).fire;
    if (fire !== undefined && !Number.isFinite(fire)) throw new TypeError("input is { fire? }");
    return { fire };
  },
  step(world, _inputs, dt) {
    for (const r of world.all(Rocket)) r.x += r.vx * dt;
  },
});

/** A range that checks each shot against the rockets rewound to `when(connection)`. */
export function range(when: (conn: Connection) => number) {
  return defineRoom({
    tickRate: 20,
    schema,
    stepper,
    history: [flights],
    onCreate({ room }) {
      room.entities.create(Rocket, { x: -20, vx: 12 });
    },
    onJoin(conn, { room }) {
      room.entities.create(Gunner, { owner: conn.player });
    },
    onTick({ room }) {
      for (const conn of room.connections.values()) {
        const fire = (conn.input as Aim | undefined)?.fire;
        if (fire === undefined) continue;
        for (const past of room.rewind(flights, when(conn)).values()) {
          const rocket = room.entities.get(past.id);
          if (rocket && Math.abs(past.x - fire) <= 0.5) room.entities.delete(rocket);
        }
      }
    },
  });
}

export default range((conn) => conn.reckonTick);
```

The test clicks on the rocket as the gunner's client reckons it, with a
100 ms round trip, and checks the same shot at the view tick too:

```ts
// rockets.test.ts
import type { RoomClient } from "@irtio/client";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import rockets, { type Aim, Gunner, Rocket, range, stepper } from "./rockets.js";

/** Clicks once on the rocket as the gunner's client draws it; returns how many rockets are left. */
async function fireAt(room: typeof rockets) {
  const t = testRoom(room);
  const gunner = await t.connect({ player: "gunner", network: { rttMs: 100 } });
  let fire: number | undefined;
  const me = gunner.predict(stepper, {
    find: (r: RoomClient) => [...r.entities.all(Gunner)].find((g) => g.owner === r.player),
    sample: (): Aim => {
      const input = { fire };
      fire = undefined;
      return input;
    },
  });
  const reckoned = me.reckon(Rocket, ["x"]);
  await t.host.tick(20);
  await t.host.advance(20);
  fire = reckoned.get([...gunner.client.entities.all(Rocket)][0]!).x;
  await t.host.tick(10);
  return [...t.live.entities.all(Rocket)].length;
}

test("a shot at a reckoned rocket where the gunner saw it hits at the reckon tick", async () => {
  expect(await fireAt(rockets)).toBe(0);
});

test("the same shot checked at the view tick misses", async () => {
  expect(await fireAt(range((conn) => conn.viewTick))).toBe(1);
});
```

A game with both kinds checks each at its own time:

```ts nocheck
// Interpolated on the shooter's screen
const players = room.rewind(poses, conn.viewTick);
// Reckoned on the shooter's timeline
const rockets = room.rewind(flights, conn.reckonTick);
```

Rewind in `onTick()`, not in the stepper: a reckon tick usually falls
after the newest recorded tick, so the rewind reads the present, which
the stepper is still moving.

## What the room keeps

- **How far back.** A view tick is never more than `MAX_REWIND_MS`
  (1000 ms) behind the room; the room clamps it. A history keeps that
  many ticks plus two: 22 ticks at 20 ticks a second, 62 at 60, 122 at 120.
- **Memory.** Each recorded entity costs 8 bytes per field per kept
  tick, plus about 128 bytes. Three fields at 60 ticks a second is 536
  bytes an entity, so 1000 players take about half a megabyte. A room's
  histories together are capped at 8 MB (`MAX_HISTORY`). Over it, the
  room logs an error once and new entities aren't recorded, so they're
  absent from `room.rewind()`, until deleted entities leave the window and
  free their share.
- **Not room state.** The history is in the room host's memory only. It
  isn't saved, isn't checkpointed, and starts empty when the room wakes
  or its room host restarts; until the room has run a tick again,
  `room.rewind()` gives the present.

## Common mistakes

- **Checking hits in the stepper.** The stepper runs on the client too,
  and has no history or view tick there. Check hits in `onTick()`.
- **Rewinding a message's shot to `connection.viewTick`.** That's the
  last input's view tick, which may be from another tick, or the
  room's tick for a client that sends no inputs. Rewind to
  the context's `viewTick` in `onMessage()` and in a
  call handler.
- **Using a view tick as a whole tick.** View ticks have a fraction.
  Pass them to `room.rewind()`. Don't use them as map keys or compare them
  with `===`.
- **Rewinding the shooter.** Its client predicts it, so it saw itself
  where the room has it now. Fire from the present position.
- **Recording every field.** Each field costs 8 bytes per tick for every
  entity of the kind. Record what the hit check reads.
- **Rewinding reckoned targets to the view tick.** A target drawn with
  `prediction.reckon()` is on the shooter's timeline; rewind it to
  `connection.reckonTick`, or check it against the present.
- **Drawing others without interpolation.** The view tick is what
  `room.interpolate()` draws. A client that draws the latest state shows
  entities about two ticks ahead of its view tick, and shots there land
  behind the target.
- **Trusting a rewound hit absolutely.** Rewinding favours the shooter:
  a target that has run behind a wall a moment ago can still be hit, by up to the
  shooter's lag. The 1000 ms cap bounds it.
