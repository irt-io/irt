---
title: "Prediction: entity property"
description: The entity read-only property of the Prediction interface is the primary root, ahead of the room by the inputs it hasn't acknowledged.
section: Client API
order: 1
api: Client API
interface: Prediction
kind: property
since: "5.0"
---

The **`entity`** read-only property of the [`Prediction`](/docs/client/prediction) interface is the primary root: the first entity `find` returns, as the room last sent it plus the inputs the room hasn't acknowledged. [`roots`](/docs/client/prediction/roots) lists it with the others.

## Value

An entity of the kind `find` returns, with its fields as properties and a `toJSON()` method as [client entities](/docs/client/client-entity) have, or `undefined`.

It's `undefined` while `find` doesn't find it: before the entity enters the client's view, while the room has deleted it and after a reconnect until the full state arrives. It's also `undefined` while a step has deleted it, until the prediction next replays from the room's state. Before each call to `sample`, it's set whenever `find` finds the entity.

## Description

Use `entity` for game logic, such as steering by where the player is, and [`render()`](/docs/client/prediction/render) for drawing, since `entity` jumps when a replay corrects it. Its fields are the stepper's to write: game code reads them.

## Examples

### Steering towards a flag

A capture-the-flag runner's `sample` reads its predicted position to steer at the flag.

```ts
// flag-runner.ts
import { connect, defineSchema, defineStepper, entity } from "@irtio/client";

const Runner = entity("runner", { owner: "string", x: "f32" });
const schema = defineSchema({ entities: [Runner] });
const stepper = defineStepper<{ dir: number }>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) r.x += (inputs.get(r.owner)?.dir ?? 0) * 5 * dt;
  },
});
const FLAG_X = 40;

const room = await connect("https://rooms.irt.io/my-game/ctf", { schema });
const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
  // Undefined before the runner is in view, so stand still until then
  sample: (p) => ({ dir: Math.sign(FLAG_X - (p.entity?.x ?? FLAG_X)) }),
});
```

## See also

- [`Prediction.render()`](/docs/client/prediction/render), for drawing
- [`Prediction.roots`](/docs/client/prediction/roots), for every root
- [`Prediction.settled`](/docs/client/prediction/settled)
- [Client prediction](/docs/client/guides/prediction#predicting-on-the-client)
