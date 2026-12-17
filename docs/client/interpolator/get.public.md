---
title: "Interpolator: get() method"
description: The get() method of the Interpolator interface returns an entity's interpolated fields at the client's render time.
section: Client API
order: 1
api: Client API
interface: Interpolator
kind: method
since: "5.0"
---

The **`get()`** method of the [`Interpolator`](/docs/client/interpolator) interface returns an entity's fields at the client's render time, a little behind the room's clock, linearly between the two states around it.

## Syntax

```ts nocheck
get(entity)
```

### Parameters

`entity`
: A [client entity](/docs/client/client-entity) of the interpolator's kind.

### Return value

An object with each field the interpolator was made with: a number for a numeric or `angle` field, and a `Quat` for a `quat` field.

### Exceptions

`IrtError`
: Thrown with the name `InvalidStateError` if the room has no ticks, once the client has the room's first `welcome` message. [`interpolate()`](/docs/client/room-client/interpolate) throws this too, but can't tell before then, so an interpolator made earlier can reach `get()`.

## Description

Call `get()` once per entity each frame. The render time is behind the room's estimated tick by how late state updates have lately arrived, plus a tick and 50 ms, so the update after it is usually already there.

- An `angle` field goes the short way round where it wraps.
- A `quat` field is blended by normalized lerp on the same side as the earlier state, so a rotation whose sign flips between states doesn't spin.
- Past the last state update, it returns that update's values.
- For an entity the interpolator has no states of, it returns the entity's own values.

An entity that stood still and starts moving moves from where it rested, not from its last recorded state.

## Examples

### Drawing a spinning asteroid

Asteroids carry a position and a `quat` rotation, which the client interpolates for a 3D scene.

```ts
// asteroids.ts
import { connect, defineSchema, entity, type Quat } from "@irtio/client";

const Asteroid = entity("asteroid", { x: "f32", y: "f32", z: "f32", spin: "quat" });
const schema = defineSchema({ entities: [Asteroid] });

const room = await connect("https://rooms.irt.io/my-game/belt", { schema });
const asteroids = room.interpolate(Asteroid, ["x", "y", "z", "spin"]);

function place(id: number, x: number, y: number, z: number, spin: Quat) {
  console.log(id, x, y, z, spin.w);
}

function frame() {
  for (const a of room.entities.all(Asteroid)) {
    const { x, y, z, spin } = asteroids.get(a);
    place(a.id, x, y, z, spin);
  }
  requestAnimationFrame(frame);
}
frame();
```

## See also

- [`RoomClient.interpolate()`](/docs/client/room-client/interpolate)
- [`Reckoner.get()`](/docs/client/reckoner/get)
- [`Prediction.render()`](/docs/client/prediction/render), for the local player
