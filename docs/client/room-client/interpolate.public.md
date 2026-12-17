---
title: "RoomClient: interpolate() method"
description: The interpolate() method of the RoomClient interface smooths fields of remote entities of a kind between state updates, for rendering.
section: Client API
order: 1
api: Client API
interface: RoomClient
kind: method
since: "5.0"
---

The **`interpolate()`** method of the [`RoomClient`](/docs/client/room-client) interface records the listed fields of every entity of a kind as state updates arrive, and returns an [`Interpolator`](/docs/client/interpolator) that gives their values between updates, for rendering.

## Syntax

```ts nocheck
interpolate(kind, fields)
```

### Parameters

`kind`
: The entity kind, made with [`entity()`](/docs/room/entity) in the room's schema.

`fields`
: An array of the names of the kind's fields to interpolate. Each is a numeric, `angle` or `quat` field. Any other is a type error.

### Return value

An [`Interpolator`](/docs/client/interpolator), whose [`get()`](/docs/client/interpolator/get) takes an entity of the kind and returns the listed fields at the client's render time.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the room has no ticks, since the render time is counted in the room's ticks. Before the room's first `welcome` message, the client can't tell, so it doesn't throw.

`TypeError`
: Thrown if a field isn't one of the kind's, or isn't a numeric, `angle` or `quat` field.

## Description

The render time is behind the room's estimated tick, from [`serverTick()`](/docs/client/room-client/servertick), by how late state updates have lately arrived, plus a tick and 50 ms, so the update after it is usually already there. `get()` returns each field linearly between the two states around it, so call it each frame. Entities already in the client's view when `interpolate()` is called are recorded from then.

An `angle` field goes the short way round where it wraps. A `quat` field goes by normalized linear interpolation on the same side as the earlier state, so a rotation whose sign flips between states doesn't spin.

Interpolate remote entities. For the local player, use [`predict()`](/docs/client/room-client/predict), which shows the player's inputs at once rather than a render time behind.

## Examples

### Drawing the other ships

A space game draws every other player's ship between the room's updates, turning each by its `angle` heading. The local ship is drawn from its prediction.

```ts
// ships.ts
import { connect, defineSchema, entity } from "@irtio/client";

const Ship = entity("ship", { owner: "string", x: "f32", y: "f32", heading: "angle" });
const schema = defineSchema({ entities: [Ship] });

const room = await connect("https://rooms.irt.io/my-game/sector-9", { schema });
const ships = room.interpolate(Ship, ["x", "y", "heading"]);
const canvas = document.querySelector("canvas")!.getContext("2d")!;

function frame() {
  canvas.clearRect(0, 0, 800, 600);
  for (const ship of room.entities.all(Ship)) {
    if (ship.owner === room.player) continue;
    const { x, y, heading } = ships.get(ship);
    canvas.setTransform(1, 0, 0, 1, x, y);
    canvas.rotate(heading);
    canvas.fillRect(-12, -6, 24, 12);
  }
  canvas.resetTransform();
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`Interpolator`](/docs/client/interpolator)
- [`RoomClient.predict()`](/docs/client/room-client/predict)
- [Client prediction](/docs/client/guides/prediction), for the local player
- [State sync and interest](/docs/room/guides/state-sync)
