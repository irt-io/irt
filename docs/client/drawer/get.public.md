---
title: "Drawer: get() method"
description: The get() method of the Drawer interface returns an entity's fields on its timeline, the local player's in the prediction's bubble and the room's outside it.
section: Client API
order: 1
api: Client API
interface: Drawer
kind: method
since: "5.0"
---

The **`get()`** method of the [`Drawer`](/docs/client/drawer) interface returns an entity's fields for drawing, on the entity's timeline: the local player's while it's in the prediction's [bubble](/docs/client/prediction/bubble), and the room's otherwise.

## Syntax

```ts nocheck
get(entity)
```

### Parameters

`entity`
: A [client entity](/docs/client/client-entity) of the drawer's kind, or a [predicted spawn](/docs/client/guides/prediction#predicted-spawns) of it from [`Prediction.all()`](/docs/client/prediction/all).

### Return value

An object with each field the drawer was made with: a number for a numeric or `angle` field, and a `Quat` for a `quat` field.

### Exceptions

None.

## Description

Call `get()` once per entity each frame. Each call draws the entity one of three ways:

- A root of the prediction, as [`Prediction.render()`](/docs/client/prediction/render) draws it with its `root` option.
- A member of the bubble, as [`Reckoner.get()`](/docs/client/reckoner/get) draws it.
- Any other entity, as [`Interpolator.get()`](/docs/client/interpolator/get) draws it.

`get()` follows every entity on the room's timeline even while it's in the bubble, so one that leaves goes on from where the room's timeline has it. An entity that leaves the bubble while it moves is drawn at half speed from where it was drawn last until it's back on the room's timeline, so it doesn't jump back. One that leaves at rest is in the same place on both timelines. After a quarter of a second with no call to `get()`, as while the page is hidden, entities on their way back are drawn on the room's timeline at once.

## Examples

### Drawing the barrels a tug tows

A tug tows barrels on a line. The stepper's `touching()` reports the barrels the prediction's roots tow, from `world.roots`, so they're in the bubble while the local tug tows them and are drawn on the line behind it.

```ts
// tug.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Tug = entity("tug", { owner: "string", x: "f32", y: "f32" });
const Barrel = entity("barrel", { x: "f32", y: "f32", towedBy: "u32" });
const schema = defineSchema({ entities: [Tug, Barrel] });
const stepper = defineStepper<{ dx: number; dy: number }>({
  step(world, inputs, dt) {
    for (const t of world.all(Tug)) {
      const input = inputs.get(t.owner);
      t.x += (input?.dx ?? 0) * 5 * dt;
      t.y += (input?.dy ?? 0) * 5 * dt;
    }
    for (const b of world.all(Barrel)) {
      const tug = [...world.all(Tug)].find((t) => t.id === b.towedBy);
      // The line pulls a barrel to within 3 of its tug
      const d = tug ? Math.hypot(b.x - tug.x, b.y - tug.y) : 0;
      if (!tug || d <= 3) continue;
      b.x = tug.x + ((b.x - tug.x) * 3) / d;
      b.y = tug.y + ((b.y - tug.y) * 3) / d;
    }
  },
  // On the client, the barrels the local tug tows
  touching(world) {
    const roots = new Set(world.roots ?? []);
    return [...world.all(Barrel)].filter((b) => roots.has(b.towedBy)).map((b) => b.id);
  },
});

const room = await connect("https://rooms.irt.io/my-game/harbour-tow", { schema });
const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Tug)].find((t) => t.owner === r.player),
  // Steaming out of the harbour
  sample: () => ({ dx: 1, dy: 0 }),
});
const barrels = me.draw(Barrel, ["x", "y"]);

function frame() {
  for (const b of room.entities.all(Barrel)) {
    const { x, y } = barrels.get(b);
    console.log(`barrel ${b.id} at ${x}, ${y}`);
  }
  requestAnimationFrame(frame);
}
frame();
```

A barrel another tug tows isn't in this client's bubble, so it's drawn on the room's timeline with that tug.

## See also

- [`Prediction.draw()`](/docs/client/prediction/draw)
- [`Reckoner.get()`](/docs/client/reckoner/get)
- [`Interpolator.get()`](/docs/client/interpolator/get)
- [`Prediction.bubble`](/docs/client/prediction/bubble)
