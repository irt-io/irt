---
title: Prediction
description: The Prediction interface of the Client API predicts the entities the local player's input drives, with the stepper the room runs.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: interface
since: "5.0"
---

The **`Prediction`** interface of the [Client API](/docs/client) predicts the entities the local player's input drives, its roots, by running the stepper the room runs on the client's own inputs. The roots are usually the local player's entity alone, or several, such as a tank's hull and turret. [`RoomClient.predict()`](/docs/client/room-client/predict) returns one.

A `Prediction<I, K>` is typed by its input `I` and by the kind `K` of the entity its `find` returns. Read [`entity`](/docs/client/prediction/entity) for game logic and [`render()`](/docs/client/prediction/render) for drawing, or a [`Drawer`](/docs/client/drawer) from [`draw()`](/docs/client/prediction/draw) to draw a kind each on its own timeline.

## Instance properties

All are read only except `mispredictions`.

[`Prediction.entity`](/docs/client/prediction/entity)
: The primary root: the room's last state plus the inputs it hasn't acknowledged, or `undefined`.

[`Prediction.roots`](/docs/client/prediction/roots)
: Every root as the prediction has it, the primary one first.

[`Prediction.bubble`](/docs/client/prediction/bubble)
: The IDs of the roots and of the members the roots act on, which a `Drawer` draws on the local player's timeline.

[`Prediction.tick`](/docs/client/prediction/tick)
: The room tick of the last input, which `entity` has been stepped through.

[`Prediction.pending`](/docs/client/prediction/pending)
: The ticks stepped ahead of the room's state.

[`Prediction.settled`](/docs/client/prediction/settled)
: Whether every root agrees with the room's last state, with no predicted spawn unresolved.

[`Prediction.mispredictions`](/docs/client/prediction/mispredictions)
: How many replays found a root's field the stepper writes different.

[`Prediction.drift`](/docs/client/prediction/drift)
: A summary of the roots' recent mispredictions, with a verdict on them.

[`Prediction.bubbleDrift`](/docs/client/prediction/bubbledrift)
: A summary of the bubble's members' recent mispredictions, with the bubble's size and a verdict.

## Instance methods

[`Prediction.render()`](/docs/client/prediction/render)
: Returns a root's fields for drawing, with recent mispredictions smoothed away.

[`Prediction.snap()`](/docs/client/prediction/snap)
: Drops the mispredictions `render()` is smoothing.

[`Prediction.onEvent()`](/docs/client/prediction/onevent)
: Handles an event kind the stepper emits for the local player, predicted and then settled by the room.

[`Prediction.all()`](/docs/client/prediction/all)
: Lists the entities of a kind as the prediction has them, predicted spawns included.

[`Prediction.get()`](/docs/client/prediction/get)
: Finds an entity as the prediction has it, by ID or a predicted spawn's stand-in ID.

[`Prediction.onSpawnResolved()`](/docs/client/prediction/onspawnresolved)
: Calls a function when the room's state shows what became of a predicted spawn.

[`Prediction.reckon()`](/docs/client/prediction/reckon)
: Returns a [`Reckoner`](/docs/client/reckoner) that draws remote entities of a kind on the prediction's timeline.

[`Prediction.draw()`](/docs/client/prediction/draw)
: Returns a [`Drawer`](/docs/client/drawer) that draws entities of a kind on the local player's timeline in the bubble and on the room's outside it.

[`Prediction.push()`](/docs/client/prediction/push)
: Sends an input for the next tick and steps the prediction with it.

[`Prediction.stop()`](/docs/client/prediction/stop)
: Stops sampling and pushing inputs.

## Events

Listen to these events with `addEventListener()`.

[`mispredict` event](/docs/client/prediction/mispredict-event)
: A replay found a root mispredicted, or the room didn't make a spawn or delete the prediction did.

## Description

Once per room tick, by the client's estimate of the room's clock, a prediction calls its `sample` function, steps the roots with the input and sends the input tagged with the room tick it's for. When the room acknowledges inputs, the prediction resets the roots to the room's state and replays the inputs the room hasn't acknowledged. A root's field a step wrote that came out different is a misprediction, which `render()` smooths away by 20% each tick's worth of time. A step that throws in a replay, or an [`onEvent()`](/docs/client/prediction/onevent) or [`onSpawnResolved()`](/docs/client/prediction/onspawnresolved) callback that throws, is reported as an uncaught error and the replay goes on.

The entities the roots touch, such as crates a player pushes, join the prediction's [bubble](/docs/client/prediction/bubble) while the roots act on them, so a `Drawer` draws them with the player rather than behind.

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

const room = await connect("https://rooms.irt.io/my-game/harbour", { schema });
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
  find: (r) => [...r.entities.all(Craft)].find((c) => c.owner === r.player),
  sample: () => {
    const input = { thrust: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0) };
    pressed.clear();
    return input;
  },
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
