---
title: "Prediction: roots property"
description: The roots read-only property of the Prediction interface lists every entity the local player's input drives, as the prediction has them.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: property
since: "5.0"
---

The **`roots`** read-only property of the [`Prediction`](/docs/client/prediction) interface lists the prediction's roots: every entity the local player's input drives, as the prediction has them, ahead of the room by the inputs it hasn't acknowledged.

## Value

A read-only array of entities, with their fields as properties and a `toJSON()` method as [client entities](/docs/client/client-entity) have. The primary root, which [`entity`](/docs/client/prediction/entity) gives, comes first, then the others in the order `find` returns them. A root a step has deleted is left out, and so is one `find` doesn't find, so the array is empty while `find` finds nothing.

## Description

`find` returns one entity or a list of them, such as a tank's hull and its turret; see [`RoomClient.predict()`](/docs/client/room-client/predict). Every root is stepped with the local player's input, replayed on each acknowledgement and checked for mispredictions, as the primary root is. Draw a root with [`render()`](/docs/client/prediction/render) and its `root` option, or with a [`Drawer`](/docs/client/drawer), which draws roots that way.

Use `roots` for game logic, as `entity` is for the primary root. Its fields are the stepper's to write: game code reads them.

## Examples

### Holding the tank still until it's whole

A tank is a hull and a turret, both driven by the player's input. Until both are in the client's view, `sample` sends an idle input, so the hull doesn't drive off without its turret.

```ts
// tank-ready.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Hull = entity("hull", { owner: "string", x: "f32", y: "f32", heading: "angle" });
const Turret = entity("turret", { owner: "string", aim: "angle" });
const schema = defineSchema({ entities: [Hull, Turret] });
const stepper = defineStepper<{ throttle: number; traverse: number }>({
  step(world, inputs, dt) {
    for (const h of world.all(Hull)) {
      const throttle = inputs.get(h.owner)?.throttle ?? 0;
      h.x += Math.cos(h.heading) * throttle * 6 * dt;
      h.y += Math.sin(h.heading) * throttle * 6 * dt;
    }
    for (const t of world.all(Turret)) t.aim += (inputs.get(t.owner)?.traverse ?? 0) * 2 * dt;
  },
});

const room = await connect("https://rooms.irt.io/my-game/tank-range", { schema });
const keys = new Set<string>();
// A tap released between two samples is never held at one, so presses wait for the next sample.
const pressed = new Set<string>();
addEventListener("keydown", (e) => {
  keys.add(e.key);
  pressed.add(e.key);
});
addEventListener("keyup", (e) => keys.delete(e.key));
const held = (key: string) => keys.has(key) || pressed.has(key);

room.predict(stepper, {
  find: (r) => [
    [...r.entities.all(Hull)].find((h) => h.owner === r.player),
    [...r.entities.all(Turret)].find((t) => t.owner === r.player),
  ],
  sample: (p) => {
    const input = { throttle: held("w") ? 1 : 0, traverse: (held("e") ? 1 : 0) - (held("q") ? 1 : 0) };
    pressed.clear();
    return p.roots.length < 2 ? { throttle: 0, traverse: 0 } : input;
  },
});
```

`roots` holds the hull first, as `find` lists it. An entry of `find`'s list that's `undefined`, as while the turret isn't in view, is left out.

## See also

- [`Prediction.entity`](/docs/client/prediction/entity), the primary root
- [`Prediction.bubble`](/docs/client/prediction/bubble)
- [`Prediction.render()`](/docs/client/prediction/render)
- [`RoomClient.predict()`](/docs/client/room-client/predict)
