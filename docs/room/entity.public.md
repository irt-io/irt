---
title: "entity() function"
description: The entity() function declares an entity kind, its name and fields, for a room's schema.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`entity()`** function declares an entity kind: its name, its fields and their types, and who may write and see them. The room and its clients import the same declaration.

## Syntax

```ts nocheck
entity(name, fields)
entity(name, fields, options)
```

### Parameters

`name`
: The kind's name: a letter or `_`, then up to 63 letters, digits or `_`, not starting with `irt_`.

`fields`
: An object of up to 255 fields, each named as `name` is, whose values are a field type such as `"u8"`, `"f32"` or `"string"`, or a declaration from [`json()`](/docs/room/json) or [`string()`](/docs/room/string). `id`, `kind` and `patch` are reserved names. The [Declaring kinds](/docs/room/guides/state-sync#declaring-kinds) section of State sync and interest lists the field types.

`options` Optional
: An object with any of these properties:

  `writable`
  : Fields an entity's owner may write from the client.

  `restricted`
  : Fields sent only to the connections with access to the entity: its owner's, and those that share an audience key with it through the room's [`audiences`](/docs/room/room-definition/audiences). Every other connection holds their defaults.

  `ownerOnly`
  : Deprecated: `restricted`'s old name, which means the same, kept until the next major version. Giving both throws.

  `hidden`
  : If `true`, the kind's entities are room state that's never sent to any connection.

  `key`
  : A `string` field that names each entity, set when it's created and never changed, so the room and its clients can find it with `entities.get(kind, key)`.

  `onOwnerLeave`
  : What happens to an entity when its owner's presence ends: `"room"` gives it back to the room, and `"delete"` deletes it. Defaults to `"room"`.

### Return value

The kind, to pass to [`defineSchema()`](/docs/room/defineschema) and to [`room.entities`](/docs/room/room/entities).

### Exceptions

`Error`
: Thrown if the kind's name or a field's name is invalid; a field name is reserved; there are more than 255 fields; a field type is unknown; `writable` or `restricted` names a field the kind doesn't have; a hidden kind has `writable` or `restricted` fields or `onOwnerLeave`; `key` isn't a `string` field or is writable or restricted; or `onOwnerLeave` has a value it doesn't know.

`RangeError`
: Thrown if the kind is larger than 61,376 bytes with every field at its initial value.

## Description

Every entity has an `id`, a number, which is why `id` isn't a field name; see [`RoomEntity.id`](/docs/room/room-entity). A game with string IDs of its own, such as tile or card IDs, keeps them in a `string` field and makes that field the kind's `key`, so the room and its clients find an entity by it with `entities.get(kind, key)`.

Neither `key` nor `onOwnerLeave` changes the schema hash; the fields, their types and `writable`, `restricted` and `hidden` do, so clients built with another declaration are refused with close code 4004.

## Examples

### Declaring a ship its pilot steers

Each player's ship is keyed by its pilot, who may write its position and heading from the client. Only the pilot gets its cargo, and the ship is deleted when the pilot's presence ends.

```ts
// ship.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Ship = entity(
  "ship",
  { pilot: "string", x: "f32", y: "f32", heading: "angle", cargo: "u16" },
  { writable: ["x", "y", "heading"], restricted: ["cargo"], key: "pilot", onOwnerLeave: "delete" },
);

export default defineRoom({
  schema: defineSchema({ entities: [Ship] }),
  onJoin(connection, { room }) {
    if (!room.entities.get(Ship, connection.player)) room.entities.create(Ship, { pilot: connection.player }, { owner: connection.player });
  },
});
```

## See also

- [Declaring kinds](/docs/room/guides/state-sync#declaring-kinds)
- [Ownership](/docs/room/guides/ownership)
- [Hidden entities](/docs/room/guides/state-sync#hidden-entities)
- [Restricted fields](/docs/room/guides/state-sync#restricted-fields)
