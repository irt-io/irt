---
title: "defineStepper() function"
description: The defineStepper() function declares a stepper, a simulation step the room and its clients share.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`defineStepper()`** function declares a stepper: a simulation step the room runs each tick and its clients run to predict, in a module both import.

## Syntax

```ts nocheck
defineStepper<I>(stepper)
```

### Parameters

`stepper`
: An object with these functions, where `I` is the type of an input:

  `step(world, inputs, dt, tick)`
  : Runs one tick. `world` holds the entities, `inputs` maps player IDs to their input for this tick, `dt` is `1 / tickRate` seconds and `tick` is the tick being stepped. A step creates entities with `world.create(kind, values, { by })`, `by` being the player whose input made it, and deletes them with `world.delete(entity)`, which the client predicts; see [Predicted spawns](/docs/client/guides/prediction#predicted-spawns).

  `parseInput(raw)` Optional
  : Runs on the room only, on an input decoded from a client; returns the input, or throws to drop it. Without it, the room passes the input as decoded. It must only validate: a client's prediction steps with the input as sent, so transform input inside `step()`, which both sides run.

  `save(world)` Optional
  : Returns the stepper's own caches for the room, as bytes or JSON, kept in room state. Runs when the room hibernates and at checkpoints, never per tick.

  `load(saved, world)` Optional
  : Gets back what `save()` returned, on wake before the room's first step.

  `release(world)` Optional
  : Frees what the stepper keeps for a `world` that's gone.

  `status(world)` Optional
  : Returns a line on what the stepper does for `world` now, or `undefined` for none. The [drift panel](/docs/tools/dev-tools#prediction-drift) shows it under the prediction, and reads it only while it's open.

  `touching(world)` Optional
  : Runs on a client's prediction only, after each live step, once a tick. Returns the IDs of the entities other than the roots that the roots touched in the step: hit, pushed, pulled or joined to, and what those touched in turn. They join the prediction's [bubble](/docs/client/prediction/bubble). Without it, the bubble takes the entities the step wrote.

  `attached(world)` Optional
  : Runs on a client's prediction only, after a step. Returns the IDs of the entities that follow the roots exactly, such as a lantern a player wears. They join the bubble, outside its member limit, and [`checkDeterminism()`](/docs/tools/testing#determinism-check) compares them with the room's as it compares the roots.

  `pulled(world)` Optional
  : Runs on a client's prediction only, after a step. Returns the IDs of the entities other than the roots whose step followed from the roots alone, such as a crate only the player drags that touched nothing else. [`checkDeterminism()`](/docs/tools/testing#determinism-check) compares them with the room's as it compares the roots.

  `disturbed(world, members)` Optional
  : Runs on a client's prediction only, after each live step, once a tick, while the bubble has members. `members` is a `Set` of the IDs of the bubble's members and of the entities joining it in that step. Returns those of them that touched in the step something the client doesn't predict, such as another player's body, so they leave the bubble. Under [`irt simulate`](/docs/tools/simulate#contacts), it also runs after every step of a bot's prediction, live or replayed, with the prediction's roots, bubble and what `touching()` returns as `members`, to count the mispredictions from contact with other players' entities apart.

### Return value

`stepper`, unchanged, typed as a `Stepper<I>`.

### Exceptions

None.

## Description

A room with a stepper needs a `tickRate`. One stepper serves every room in a room host, so a stepper that keeps caches keys them by `world`. Bots' inputs reach `step()` under their player IDs, without `parseInput()`.

On a client's prediction, `world` has four more properties, which are `undefined` on the room:

`world.predicted`
: The primary root, the entity [`Prediction.entity`](/docs/client/prediction/entity) gives.

`world.roots`
: A read-only array of the IDs of the prediction's [roots](/docs/client/prediction/roots), the entities the local player's input drives, the primary one first.

`world.stateTick`
: A number: the room tick of the state the client holds.

`world.live`
: A boolean: `true` on the step that sends its input, and `false` when the prediction replays it.

A [physics stepper](/docs/room/physics-sdk) has `touching()`, `attached()`, `pulled()` and `disturbed()`. Without `touching()`, every entity a step writes joins the bubble, such as every rocket in flight, so give a stepper of your own one when its steps move entities the player doesn't act on.

## Examples

### Moving gliders with a shared step

The stepper checks each thrust input on the room and moves every glider by its owner's thrust. The same `stepper` export is what a client predicts with.

```ts
// glide.ts
import { defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";

const Glider = entity("glider", { owner: "string", x: "f32", vx: "f32" });
type Thrust = -1 | 0 | 1;

export const stepper = defineStepper<Thrust>({
  parseInput(raw) {
    if (raw !== -1 && raw !== 0 && raw !== 1) throw new TypeError("thrust is -1, 0 or 1");
    return raw;
  },
  step(world, inputs, dt) {
    for (const g of world.all(Glider)) {
      g.vx = g.vx * 0.98 + (inputs.get(g.owner) ?? 0) * 4 * dt;
      g.x += g.vx * dt;
    }
  },
});

export default defineRoom({
  tickRate: 30,
  schema: defineSchema({ entities: [Glider] }),
  stepper,
  onJoin(connection, { room }) {
    room.entities.create(Glider, { owner: connection.player });
  },
});
```

### Reporting the snow a plough pushes

A snowplough pushes snowbanks ahead of it. The step records the banks a root pushed, kept per `world`, and `touching()` returns them, so a client draws them with its own plough.

```ts
// plough.ts
import { defineStepper, entity } from "@irtio/room";

const Plough = entity("plough", { owner: "string", x: "f32" });
const Snowbank = entity("snowbank", { x: "f32" });
const pushed = new WeakMap<object, number[]>();

export const stepper = defineStepper<number>({
  step(world, inputs, dt) {
    const banks: number[] = [];
    for (const p of world.all(Plough)) {
      p.x += (inputs.get(p.owner) ?? 0) * 3 * dt;
      for (const s of world.all(Snowbank)) {
        if (s.x < p.x || s.x > p.x + 1) continue;
        s.x = p.x + 1;
        if (world.roots?.includes(p.id)) banks.push(s.id);
      }
    }
    pushed.set(world, banks);
  },
  touching: (world) => pushed.get(world) ?? [],
});
```

## See also

- [`@irtio/physics`](/docs/room/physics-sdk), a stepper built on Rapier
- [`Prediction.bubble`](/docs/client/prediction/bubble), what `touching()`, `attached()` and `disturbed()` feed
- [Writing the stepper](/docs/client/guides/prediction#writing-the-stepper), in the client prediction guide
- [Physics](/docs/room/guides/physics)
