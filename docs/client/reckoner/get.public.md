---
title: "Reckoner: get() method"
description: The get() method of the Reckoner interface returns an entity's fields as the prediction world has them, carried on to the time being drawn.
section: Client API
order: 1
api: Client API
interface: Reckoner
kind: method
since: "5.0"
---

The **`get()`** method of the [`Reckoner`](/docs/client/reckoner) interface returns an entity's fields as the prediction world has them at the time being drawn: a tick behind the prediction's last step, at [`Prediction.tick`](/docs/client/prediction/tick), between the steps either side, as [`Prediction.render()`](/docs/client/prediction/render) draws the local player. It's never drawn past where a step stops it.

## Syntax

```ts nocheck
get(entity)
```

### Parameters

`entity`
: A [client entity](/docs/client/client-entity) of the reckoner's kind, or a [predicted spawn](/docs/client/guides/prediction#predicted-spawns) of it from [`Prediction.all()`](/docs/client/prediction/all). When a spawn resolves, the reckoner carries its track over to the room's entity.

### Return value

An object with each field the reckoner was made with: a number for a numeric or `angle` field, and a `Quat` for a `quat` field.

### Exceptions

None.

## Description

Call `get()` once per entity each frame. It moves smoothly between steps, and by about a tick's movement past where a step stops the entity. When a replay moves a field a step wrote, `get()` adds what the replay moved where the entity is drawn, which shrinks by 20% for each tick's worth of time, so the entity eases onto its new path however many steps run in a frame.

`get()` returns the entity's own values, as the room last sent them:

- for a field no step wrote
- for every field before the prediction steps
- for an entity that entered the client's view since the prediction's last step

Once the prediction steps such an entity, `get()` eases from where it drew it onto the prediction's timeline, so it doesn't jump ahead. Across a reconnect, it holds each entity where it last drew it until the prediction steps again, then eases on from there.

When [the lead](/docs/client/guides/prediction#the-lead) changes, as right after connecting or when the round trip grows, reckoned entities are drawn on the lead `render()` eases toward it, so they speed up or slow down a little rather than jumping. For a few seconds after the lead rises they're drawn further back, between the steps either side, from the last 32. Against a room older than client protocol 9, they're drawn at the last step, carried on at its velocity for the part of a tick since, since such a room reads the input's reckon fraction from a tick later.

## Examples

### Drawing arrows in flight

Arrows fly by their velocity in the stepper, and the client draws each one where `get()` puts it, turned to its heading.

```ts
// arrows.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Archer = entity("archer", { owner: "string", x: "f32" });
const Arrow = entity("arrow", { x: "f32", y: "f32", heading: "angle", speed: "f32" });
const schema = defineSchema({ entities: [Archer, Arrow] });
const stepper = defineStepper<{ dx: number }>({
  step(world, inputs, dt) {
    for (const a of world.all(Arrow)) {
      a.x += Math.cos(a.heading) * a.speed * dt;
      a.y += Math.sin(a.heading) * a.speed * dt;
    }
    for (const p of world.all(Archer)) p.x += (inputs.get(p.owner)?.dx ?? 0) * 3 * dt;
  },
});

const room = await connect("https://rooms.irt.io/my-game/range", { schema });
const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Archer)].find((p) => p.owner === r.player),
  sample: () => ({ dx: 0 }),
});
const arrows = me.reckon(Arrow, ["x", "y", "heading"]);

function frame() {
  for (const a of room.entities.all(Arrow)) {
    const { x, y, heading } = arrows.get(a);
    console.log(`arrow ${a.id} at ${x}, ${y} facing ${heading}`);
  }
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`Prediction.reckon()`](/docs/client/prediction/reckon)
- [`Interpolator.get()`](/docs/client/interpolator/get)
- [Reckoning remote entities](/docs/client/guides/prediction#reckoning-remote-entities)
