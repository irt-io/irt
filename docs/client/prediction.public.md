---
title: Prediction
description: The Prediction interface of the Client API predicts one entity, usually the local player, with the stepper the room runs.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: interface
since: "5.0"
---

The **`Prediction`** interface of the [Client API](/docs/client) predicts one entity the client controls, usually the local player, by running the stepper the room runs on the client's own inputs. [`RoomClient.predict()`](/docs/client/room-client/predict) returns one.

A `Prediction<I, K>` is typed by its input `I` and by the kind `K` of the entity its `find` returns. Read [`entity`](/docs/client/prediction/entity) for game logic and [`render()`](/docs/client/prediction/render) for drawing.

## Instance properties

All are read only except `mispredictions`.

[`Prediction.entity`](/docs/client/prediction/entity)
: The predicted entity: the room's last state plus the inputs it hasn't acknowledged, or `undefined`.

[`Prediction.tick`](/docs/client/prediction/tick)
: The room tick of the last input, which `entity` has been stepped through.

[`Prediction.pending`](/docs/client/prediction/pending)
: The ticks stepped ahead of the room's state.

[`Prediction.settled`](/docs/client/prediction/settled)
: Whether `entity` agrees with the room's last state.

[`Prediction.mispredictions`](/docs/client/prediction/mispredictions)
: How many replays found a field the stepper writes different.

[`Prediction.drift`](/docs/client/prediction/drift)
: A summary of recent mispredictions, with a verdict on them.

## Instance methods

[`Prediction.render()`](/docs/client/prediction/render)
: Returns fields for drawing, with recent mispredictions smoothed away.

[`Prediction.snap()`](/docs/client/prediction/snap)
: Drops the mispredictions `render()` is smoothing.

[`Prediction.onEvent()`](/docs/client/prediction/onevent)
: Handles an event kind the stepper emits for the local player, predicted and then settled by the room.

[`Prediction.reckon()`](/docs/client/prediction/reckon)
: Returns a [`Reckoner`](/docs/client/reckoner) that draws remote entities of a kind on the prediction's timeline.

[`Prediction.push()`](/docs/client/prediction/push)
: Sends an input for the next tick and steps the prediction with it.

[`Prediction.stop()`](/docs/client/prediction/stop)
: Stops sampling and pushing inputs.

## Events

Listen to these events with `addEventListener()`.

[`mispredict` event](/docs/client/prediction/mispredict-event)
: A replay found a misprediction.

## Description

Once per room tick, by the client's estimate of the room's clock, a prediction calls its `sample` function, steps the predicted entity with the input and sends the input tagged with the room tick it's for. When the room acknowledges inputs, the prediction resets the entity to the room's state and replays the inputs the room hasn't acknowledged. A field a step wrote that came out different is a misprediction, which `render()` smooths away by 20% each tick's worth of time.

A client runs one prediction at a time. On a reconnect or a new room generation, a prediction drops its state and starts again from the room's state. [Client prediction](/docs/client/guides/prediction) explains inputs, acknowledgements and replays in full.

## Examples

### Predicting the local hovercraft

The client predicts its own hovercraft from the arrow keys and draws it each frame.

```ts
// hovercraft.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Craft = entity("craft", { owner: "string", x: "f32", y: "f32" });
const schema = defineSchema({ entities: [Craft] });
const stepper = defineStepper<{ thrust: number }>({
  step(world, inputs, dt) {
    for (const c of world.all(Craft)) c.x += (inputs.get(c.owner)?.thrust ?? 0) * 8 * dt;
  },
});

const room = await connect("harbour", { schema });
const keys = new Set<string>();
addEventListener("keydown", (e) => keys.add(e.key));
addEventListener("keyup", (e) => keys.delete(e.key));

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Craft)].find((c) => c.owner === r.player),
  sample: () => ({ thrust: (keys.has("ArrowRight") ? 1 : 0) - (keys.has("ArrowLeft") ? 1 : 0) }),
});

function frame() {
  const { x, y } = me.render(["x", "y"]);
  console.log(`hovercraft at ${x}, ${y}`);
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`RoomClient.predict()`](/docs/client/room-client/predict)
- [`Interpolator`](/docs/client/interpolator), for remote entities
- [`defineStepper()`](/docs/room/definestepper), the step the room and the prediction share
- [Client prediction](/docs/client/guides/prediction)
