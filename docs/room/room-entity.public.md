---
title: RoomEntity
description: The RoomEntity interface of the Room API is one entity, the shared state or a player's private state, read and written in place.
section: Room API
order: 1
api: Room API
interface: RoomEntity
kind: interface
since: "5.0"
---

The **`RoomEntity`** interface of the [Room API](/docs/room) is one entity of a room, read and written in place: an entity from [`room.entities`](/docs/room/room/entities), the shared state [`room.state`](/docs/room/room/state) or a player's private state from [`room.private()`](/docs/room/room/private). It has a property for each field of its kind, and `id`, `kind` and `patch()`.

Room code never constructs a `RoomEntity`. [`Entities.create()`](/docs/room/entities/create) makes one, and the room makes the shared and private state.

## Instance properties

`RoomEntity.id`
: The entity's ID, a number: 0 for the shared state, 1 for private state and from 2 for entities. It stays the same for the entity's life, across hibernation, and is how [`Entities.get()`](/docs/room/entities/get) and a stepper's `world.get()` find it. A game's own string IDs, such as card IDs, go in a field the kind declares as its [`key`](/docs/room/entity#parameters). Read only.

`RoomEntity.kind`
: The entity's kind, the object [`entity()`](/docs/room/entity) returned. Compare it with your kinds to tell what an entity from `get(id)` is; `kind.name` is the kind's name. Read only.

## Instance methods

[`RoomEntity.patch()`](#patch)
: Writes bytes into a `bytes` field at an offset, and sends clients only the bytes that changed.

## Description

`RoomEntity<K>` takes the entity's kind, `typeof` what `entity()` returned, and types each field property with its field's type. It's the same type as the `WorldEntity` a stepper's world holds, on the room and in a client's prediction.

### Field values

Each field of the kind is a property of the entity. Reading it gives the current value. Setting it checks the value and records the change, which goes to the clients that see the entity in the next state update.

- Setting a field to the value it holds already changes nothing and sends nothing.
- A value the field can't hold is refused: the field keeps its value, and the room logs an error naming the field, the value and the line that wrote it. That's a value of the wrong type, a fraction for an integer field, `NaN` or an infinity for an `f32`, `f64` or `angle` field, a number out of its field's range, or a value over its size limit. The room keeps running, and the log repeats at most once a minute for each field. A value refused in [`create()`](/docs/room/entities/create) leaves the field at its default. A client's prediction refuses the same writes in its steps, so it steps on as the room does.
- A write that would make the entity over 61,376 bytes encoded throws a `RangeError`; split the data across several entities.
- `f32` and `angle` values are rounded with `Math.fround()`, so reading back gives the rounded number.
- A `quat` reads as a frozen `{ x, y, z, w }`. A write takes any object with those finite numbers and is scaled to length 1; one of length 0 throws a `RangeError`.
- A `bytes` write keeps a copy of the array, and a `json` write keeps a copy of the value, so changing your object afterwards changes nothing. Changing the value a field holds in place records no change either: assign a new value, or for `bytes` use [`patch()`](#patch).
- The key field of a kind with a `key` is fixed for the entity's life: setting it throws a `TypeError`.
- Writing a field of a deleted entity throws an `Error`. Reading it still gives the values it had.

For the field types and their limits, see [Declaring kinds](/docs/room/guides/state-sync#declaring-kinds).

### Defaults

A field left out of `create()`, and every field of new shared and private state, starts at its default:

| Field type | Default |
|---|---|
| `bool` | `false` |
| numbers and `angle` | `0` |
| `string`, `string(max)` | `""` |
| `bytes` | an empty `Uint8Array` |
| `json` | `null` |
| `json<T>(initial)` | a copy of `initial`, its own for each entity |
| `quat` | the identity rotation, `{ x: 0, y: 0, z: 0, w: 1 }` |

### `patch()`

The **`patch()`** method writes bytes into a `bytes` field at an offset, and clients get only the bytes that changed, not the whole field.

```ts nocheck
patch(field, offset, bytes)
```

`field`
: The name of one of the kind's `bytes` fields.

`offset`
: Where to write, a whole number of bytes from the start of the field.

`bytes`
: A `Uint8Array` to write there.

It returns nothing. A write past the end of the field grows it, filling any gap with zeros, up to the 48 KB a `bytes` field holds. Writing bytes the field holds already changes nothing.

The changed ranges go out in the next state update. When the ranges patched since the last update add up to half the field or more, the whole field goes instead.

It throws:

`TypeError`
: Thrown if `field` isn't a `bytes` field of the kind or `bytes` isn't a `Uint8Array`.

`RangeError`
: Thrown if `offset` isn't a whole number, the write would end past 48 KB or the grown field would make the entity over 61,376 bytes encoded.

`Error`
: Thrown if the entity was deleted.

## Examples

### Painting pixels on a shared canvas

The canvas is one `bytes` field in the shared state. Each valid paint message patches a single pixel, so clients get one byte rather than the whole canvas.

```ts
// canvas.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const SIZE = 64;
const Canvas = entity("canvas", { pixels: "bytes", painted: "u32" });

export default defineRoom({
  schema: defineSchema({ state: Canvas }),
  onCreate({ room }) {
    room.state.pixels = new Uint8Array(SIZE * SIZE);
  },
  onMessage(message, { room }) {
    const m = message as { x?: unknown; y?: unknown; color?: unknown } | null;
    if (typeof m?.x !== "number" || typeof m.y !== "number" || typeof m.color !== "number") return;
    if (![m.x, m.y].every((v) => Number.isInteger(v) && v >= 0 && v < SIZE) || !Number.isInteger(m.color) || m.color < 0 || m.color > 255) return;
    room.state.patch("pixels", m.y * SIZE + m.x, new Uint8Array([m.color]));
    room.state.painted += 1;
  },
});
```

## See also

- [`Entities`](/docs/room/entities)
- [State sync](/docs/room/guides/state-sync)
- [Room API on one page](/docs/room/one-page#entities)
