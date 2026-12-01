---
title: "Prediction: render() method"
description: The render() method of the Prediction interface returns the predicted entity's fields for drawing, with recent mispredictions smoothed away.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: method
since: "5.0"
---

The **`render()`** method of the [`Prediction`](/docs/client/prediction) interface returns fields of the predicted entity for drawing: the prediction a tick behind its newest step, between the steps either side, so the entity moves smoothly at any frame rate, plus a decaying share of recent mispredictions, so a correction eases in rather than jumps.

## Syntax

```ts nocheck
render(fields)
render(fields, options)
```

### Parameters

`fields`
: An array of the names of the kind's numeric, `angle` and `quat` fields. Any other field is a type error.

`options` Optional
: An object with this property:

  `snapDistance`
  : A number. A misprediction of the listed numeric fields longer than this, measured as a Euclidean distance over them, is dropped instead of smoothed, as after a teleport, and so is the listed `quat` fields' with it.

### Return value

An object with each listed field: a number for a numeric or `angle` field, and a `Quat` for a `quat` field.

Before the first input, it's the room's state of the entity. While `find` finds nothing, each listed field is `NaN`, `quat` fields included.

### Exceptions

None.

## Description

The prediction steps once a room tick, which is usually less often than the screen draws. Drawn at its newest step, the entity would move a tick's distance on some frames and none on others, a judder that shows at 30 ticks a second on a 60 Hz screen. So `render()` draws a tick behind the newest step, blending the two steps around that time by how far into the tick the room's clock is. That costs up to a tick of delay, and never overshoots where the steps stopped. A jump between two steps longer than `snapDistance` is drawn at once. When [the lead](/docs/client/guides/prediction#the-lead) changes, the time drawn eases to it by up to a tenth of real time, so the entity speeds up or slows down a little rather than jumping a tick.

A misprediction is measured where it's drawn: the difference the replay made at the time `render()` draws, which can be much more than at the newest step, as when a jump the room never got is over by then but still in the air where it's drawn. For each tick's worth of time, the share of it that `render()` still adds shrinks by 20%, between ticks as well as at them, and however many steps run at once. An `angle` correction turns the short way round, and a `quat` correction is a rotation smoothed back toward none.

A misprediction dropped for `snapDistance` resets [`drift`](/docs/client/prediction/drift) too, since a teleport isn't drift. To drop every correction at once, call [`snap()`](/docs/client/prediction/snap).

## Examples

### Drawing a kart that respawns

A kart drawn each frame from `render()`. A respawn moves it across the track, which `snapDistance` draws at once rather than sliding.

```ts
// kart.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Kart = entity("kart", { owner: "string", x: "f32", y: "f32", heading: "angle" });
const schema = defineSchema({ entities: [Kart] });
const stepper = defineStepper<{ steer: number }>({
  step(world, inputs, dt) {
    for (const k of world.all(Kart)) {
      k.heading += (inputs.get(k.owner)?.steer ?? 0) * 2 * dt;
      k.x += Math.cos(k.heading) * 10 * dt;
      k.y += Math.sin(k.heading) * 10 * dt;
    }
  },
});

const room = await connect("circuit", { schema });
const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Kart)].find((k) => k.owner === r.player),
  sample: () => ({ steer: 0 }),
});

function frame() {
  const kart = me.render(["x", "y", "heading"], { snapDistance: 30 });
  console.log(kart.x, kart.y, kart.heading);
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`Prediction.snap()`](/docs/client/prediction/snap)
- [`Prediction.entity`](/docs/client/prediction/entity), for game logic
- [`Interpolator.get()`](/docs/client/interpolator/get), for remote entities
- [Respawns and teleports](/docs/client/guides/prediction#respawns-and-teleports)
