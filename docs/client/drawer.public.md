---
title: Drawer
description: The Drawer interface of the Client API draws entities of one kind each on its own timeline, the prediction's bubble on the local player's and the rest on the room's.
section: Client API
order: 1
api: Client API
interface: Drawer
kind: interface
since: "5.0"
---

The **`Drawer`** interface of the [Client API](/docs/client) draws entities of one kind each on its own timeline: those in a prediction's [bubble](/docs/client/prediction/bubble) on the local player's, and the rest on the room's. [`Prediction.draw()`](/docs/client/prediction/draw) returns one.

## Instance properties

All are read only.

[`Drawer.kind`](#kind)
: The kind it draws. Read only.

[`Drawer.fields`](#fields)
: The fields it draws. Read only.

## Instance methods

[`Drawer.get()`](/docs/client/drawer/get)
: Returns an entity's fields on its timeline, at the time being drawn.

## Description

The local player is predicted ahead of the room's clock and remote entities are drawn behind it. Drawn either way alone, a lantern the player wears or a crate the player pushes lags the player's hands, or a crate on the far side of the room is drawn where the client can't know it is yet. A drawer draws each entity where it belongs: a root of the prediction as [`Prediction.render()`](/docs/client/prediction/render) draws it, a member of the bubble as a [`Reckoner`](/docs/client/reckoner) draws it and any other entity as an [`Interpolator`](/docs/client/interpolator) draws it.

### kind

The entity kind passed to `draw()`.

### fields

The array of field names passed to `draw()`, the ones [`get()`](/docs/client/drawer/get) returns.

## Examples

### Drawing lanterns a lamplighter carries

A lamplighter picks up lanterns and carries them. A carried lantern is in the bubble and drawn in the lamplighter's hand; the rest hang where the room has them.

```ts
// lanterns.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Lamplighter = entity("lamplighter", { owner: "string", x: "f32", y: "f32" });
const Lantern = entity("lantern", { x: "f32", y: "f32", carrier: "string" });
const schema = defineSchema({ entities: [Lamplighter, Lantern] });
const stepper = defineStepper<{ dx: number }>({
  step(world, inputs, dt) {
    for (const p of world.all(Lamplighter)) {
      const dx = inputs.get(p.owner)?.dx ?? 0;
      if (dx === 0) continue;
      p.x += dx * 4 * dt;
      for (const l of world.all(Lantern)) {
        if (l.carrier !== p.owner) continue;
        l.x = p.x;
        l.y = p.y + 1.2;
      }
    }
  },
});

const room = await connect("https://rooms.irt.io/my-game/old-town", { schema });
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
  find: (r) => [...r.entities.all(Lamplighter)].find((p) => p.owner === r.player),
  sample: () => {
    const input = { dx: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0) };
    pressed.clear();
    return input;
  },
  idle: (input) => input.dx === 0,
});
const lanterns = me.draw(Lantern, ["x", "y"]);
```

The step moves only a lamplighter with an input, and a client has only its own player's, so on the client it writes only the lanterns the local player carries. Those join the bubble, since the stepper has no `touching()`. Each frame, `lanterns.get(lantern)` gives where to draw a lantern.

## See also

- [`Prediction.draw()`](/docs/client/prediction/draw)
- [`Prediction.bubble`](/docs/client/prediction/bubble)
- [`Reckoner`](/docs/client/reckoner)
- [`Interpolator`](/docs/client/interpolator)
