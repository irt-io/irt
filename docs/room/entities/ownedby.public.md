---
title: "Entities: ownedBy() method"
description: The ownedBy() method of the Entities interface returns an iterator over the entities of a kind that a player owns.
section: Room API
order: 1
api: Room API
interface: Entities
kind: method
since: "5.0"
---

The **`ownedBy()`** method of the [`Entities`](/docs/room/entities) interface returns an iterator over the entities of a kind that a player owns.

## Syntax

```ts nocheck
ownedBy(player, kind)
```

### Parameters

`player`
: The player ID.

`kind`
: The kind of entities to list.

### Return value

An iterator of [`RoomEntity`](/docs/room/room-entity) objects of `kind`, which yields nothing for a player who owns none. It doesn't include the player's private state.

### Exceptions

None.

## Description

The room keeps an index by owner, so `ownedBy()` visits only what the player owns, not every entity of the kind. Ownership survives reconnects and hibernation, so [`onJoin()`](/docs/room/room-definition/onjoin) can find what a returning player already owns.

## Examples

### Capping the towers a player can build

```ts
// towers.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Tower = entity("tower", { x: "i16", y: "i16" });
const MAX_TOWERS = 5;

export default defineRoom({
  schema: defineSchema({ entities: [Tower] }),
  onMessage(message, { room, connection }) {
    const at = (message as { build?: { x: number; y: number } } | null)?.build;
    if (!at || !Number.isInteger(at.x) || !Number.isInteger(at.y)) return;
    if ([...room.entities.ownedBy(connection.player, Tower)].length >= MAX_TOWERS) {
      room.send(connection, { type: "error", reason: "tower limit" });
      return;
    }
    room.entities.create(Tower, { x: at.x, y: at.y }, { owner: connection.player });
  },
});
```

## See also

- [`Entities.ownerOf()`](/docs/room/entities/ownerof)
- [Ownership](/docs/room/guides/ownership)
