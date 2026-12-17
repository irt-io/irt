---
title: "RoomDefinition: stepper property"
description: The stepper property of a room definition is the simulation step the room and its clients share, which the room runs each tick with the players' inputs.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`stepper`** property of a [room definition](/docs/room/room-definition) is the simulation step the room and its clients share. The room runs it each tick with the players' inputs, and clients run the same step to predict.

## Value

A `Stepper`, made with [`defineStepper()`](/docs/room/definestepper). It needs a [`tickRate`](/docs/room/room-definition/tickrate).

### Exceptions

`Error`
: Thrown if the room has no `tickRate`, when [`defineRoom()`](/docs/room/defineroom) checks the definition. The types reject it too.

## Description

Each tick, after applying owner writes through [`writes`](/docs/room/room-definition/writes), the room runs the stepper's `step()` with the room's entities as its `world`, a map of each player's input for this tick, `dt` and the tick. Then it runs the [`events`](/docs/room/room-definition/events) handlers for the events the step emitted, then [`onTick()`](/docs/room/room-definition/ontick), sends the state update and acknowledges the inputs it applied. A bot's `tick()` sets its input before the stepper runs.

The stepper's `parseInput()` runs on the room only, on each input as it arrives; throw there to drop a bad one. Its `save()` and `load()` keep a cache of its own, such as a physics engine's world, in room state: `save()` runs every 30 seconds, on hibernate and on drain, and `load()` on wake, before [`onWake()`](/docs/room/room-definition/onwake). One stepper object serves every room in a room host, so key such caches by `world`.

An error in the stepper stops the room; see [Hook errors](/docs/room/room-definition#hook-errors).

## Examples

### Moving boats with a shared stepper

The stepper is in a module the client imports too, so the client runs the same step to predict.

```ts
// shared.ts
import { defineSchema, defineStepper, entity } from "@irtio/room";

export const Boat = entity("boat", { owner: "string", x: "f32" });
export const schema = defineSchema({ entities: [Boat] });

export const stepper = defineStepper<number>({
  parseInput(raw) {
    if (raw !== -1 && raw !== 0 && raw !== 1) throw new TypeError("input is -1, 0 or 1");
    return raw;
  },
  step(world, inputs, dt) {
    for (const boat of world.all(Boat)) boat.x += (inputs.get(boat.owner) ?? 0) * 3 * dt;
  },
});
```

The room runs the stepper at its tick rate and gives each player a boat.

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Boat, schema, stepper } from "./shared.js";

export default defineRoom({
  schema,
  tickRate: 30,
  stepper,
  onJoin(connection, { room }) {
    const mine = [...room.entities.all(Boat)].some((b) => b.owner === connection.player);
    if (!mine) room.entities.create(Boat, { owner: connection.player });
  },
});
```

## See also

- [Prediction](/docs/client/guides/prediction)
- [Steppers](/docs/room/guides/room-state#steppers)
