---
title: "Entities: create() method"
description: The create() method of the Entities interface creates an entity of a kind and returns it.
section: Room API
order: 1
api: Room API
interface: Entities
kind: method
since: "5.0"
---

The **`create()`** method of the [`Entities`](/docs/room/entities) interface creates an entity of a kind and returns it. Clients that see it get it in the next state update.

## Syntax

```ts nocheck
create(kind)
create(kind, values)
create(kind, values, options)
```

### Parameters

`kind`
: The entity's kind, one of the kinds in the schema's `entities`.

`values` Optional
: An object with values for any of the kind's fields. A field left out gets its default; see the [Defaults](/docs/room/room-entity#defaults) section of `RoomEntity`.

`options` Optional
: An object with any of these properties:

  `id`
  : The entity's ID, an integer from 2 to `MAX_ENTITY_ID` (2^32 − 1) that no live entity has. Without it, the entity gets the next automatic ID.

  `owner`
  : The player ID of the player who owns the entity from the start, a non-empty string of at most `MAX_PLAYER_ID` (256) characters. Without it, the room owns it.

### Return value

The new [`RoomEntity`](/docs/room/room-entity).

### Exceptions

`Error`
: Thrown if `kind` isn't in the room's schema, or is its shared or private state kind; if `id` is taken by a live entity; if the kind is hidden and `owner` is given; or, for a kind with a key, if the key is missing, `""` or taken by a live entity of the kind. The message names the entity that has the ID or key.

`TypeError`
: Thrown if `values` names a field the kind doesn't have, if a value has the wrong type or if `owner` isn't a valid player ID.

`RangeError`
: Thrown if `id` is out of range or not an integer, if a number is out of its field's range or a value is over its size limit, or if the entity would be over 61,376 bytes encoded.

## Description

Automatic IDs start at 2, since 0 and 1 are the shared and private state, and each is above every ID the room has used, so an automatic ID is never reused. An explicit `id` lets the room and its clients compute an entity's ID, such as a chunk's from its coordinates. An automatic ID created earlier can take an ID you meant to compute, so create entities with computed IDs first, in [`onCreate()`](/docs/room/room-definition/oncreate). A deleted entity's ID can be given to a new one with `id`, even in the same tick.

An entity created and deleted before the next state update sends nothing to clients.

## Examples

### Building a level's doors from its file

The doors' IDs come from the level file, and each door has a key, so the room and its clients can find a door by name.

```ts
// level.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Door = entity("door", { name: "string", locked: "bool" }, { key: "name" });
const LEVEL = [
  { id: 100, name: "armory", locked: true },
  { id: 101, name: "hall", locked: false },
];

export default defineRoom({
  schema: defineSchema({ entities: [Door] }),
  onCreate({ room }) {
    for (const { id, name, locked } of LEVEL) room.entities.create(Door, { name, locked }, { id });
  },
});
```

## See also

- [`Entities.delete()`](/docs/room/entities/delete)
- [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups)
- [Ownership](/docs/room/guides/ownership)
