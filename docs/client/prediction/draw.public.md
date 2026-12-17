---
title: "Prediction: draw() method"
description: The draw() method of the Prediction interface returns a Drawer that draws entities of a kind each on its own timeline, the bubble's on the local player's and the rest on the room's.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: method
since: "5.0"
---

The **`draw()`** method of the [`Prediction`](/docs/client/prediction) interface returns a [`Drawer`](/docs/client/drawer) that draws entities of a kind each on its own timeline: those in the prediction's [bubble](/docs/client/prediction/bubble) on the local player's, and the rest on the room's.

## Syntax

```ts nocheck
draw(kind, fields)
```

### Parameters

`kind`
: The entity kind to draw, as `entity()` declared it.

`fields`
: An array of the names of the kind's numeric, `angle` and `quat` fields to draw. Any other field is a type error.

### Return value

A [`Drawer`](/docs/client/drawer) for the kind and fields. Call its [`get()`](/docs/client/drawer/get) each frame.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the room has no ticks.

`TypeError`
: Thrown if a field isn't one of the kind's fields, or isn't a numeric, `angle` or `quat` field.

## Description

`draw()` combines the three ways a client draws an entity, and picks one for each entity each frame:

- A root is drawn as [`render()`](/docs/client/prediction/render) draws it.
- A member of the bubble is drawn as a [`Reckoner`](/docs/client/reckoner) draws it, on the local player's timeline.
- Any other entity is drawn as an [`Interpolator`](/docs/client/interpolator) draws it, on the room's timeline.

So a crate the player pushes is drawn against the player's hands, and a crate nobody touches is drawn as the room sent it. An entity that leaves the bubble while moving doesn't jump back to the room's timeline: it's drawn at half speed until it reaches it.

Other players' bodies join the bubble only if the stepper's `touching()` names them, and the physics stepper's never does, so `draw()` draws them on the room's timeline, a round trip and more behind. In a room whose schema declares `held`, draw other players with [`reckon()`](/docs/client/prediction/reckon), which steps them with their held inputs; there `draw()` warns once in the console when it draws an entity of a root's kind on the room's timeline. See [Predicting other players](/docs/client/guides/prediction#predicting-other-players).

Make one drawer per kind and keep it. The fields a drawer draws are the ones a member's misprediction is measured over in [`bubbleDrift`](/docs/client/prediction/bubbledrift).

## Examples

### Drawing crates a porter pushes

A porter pushes crates along a dock. The stepper moves a crate the porter walks into, so crates the porter pushes join the bubble and are drawn with the porter.

```ts
// dock.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Porter = entity("porter", { owner: "string", x: "f32" });
const Crate = entity("crate", { x: "f32" });
const schema = defineSchema({ entities: [Porter, Crate] });
const stepper = defineStepper<{ walk: number }>({
  step(world, inputs, dt) {
    for (const p of world.all(Porter)) {
      const walk = inputs.get(p.owner)?.walk ?? 0;
      if (walk === 0) continue;
      p.x += walk * 3 * dt;
      // A crate in the porter's way goes ahead of it
      for (const c of world.all(Crate)) if (Math.abs(c.x - p.x) < 1) c.x = p.x + Math.sign(walk);
    }
  },
});

const room = await connect("https://rooms.irt.io/my-game/dock", { schema });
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
  find: (r) => [...r.entities.all(Porter)].find((p) => p.owner === r.player),
  sample: () => {
    const input = { walk: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0) };
    pressed.clear();
    return input;
  },
  idle: (input) => input.walk === 0,
});
const crates = me.draw(Crate, ["x"]);

function frame() {
  for (const c of room.entities.all(Crate)) console.log(`crate ${c.id} at ${crates.get(c).x}`);
  requestAnimationFrame(frame);
}
frame();
```

The stepper has no `touching()`, so the bubble takes the crates the step wrote. A client's step has only the local player's input, so it writes only the crates the local porter pushes.

## See also

- [`Drawer`](/docs/client/drawer)
- [`Prediction.bubble`](/docs/client/prediction/bubble)
- [`Prediction.reckon()`](/docs/client/prediction/reckon)
- [`RoomClient.interpolate()`](/docs/client/room-client/interpolate)
- [Client prediction](/docs/client/guides/prediction)
