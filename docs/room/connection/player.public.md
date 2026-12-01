---
title: "Connection: player property"
description: The player read-only property of the Connection interface is the player ID of the player who opened the connection.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.0"
---

The **`player`** read-only property of the [`Connection`](/docs/room/connection) interface is the player ID of the player who opened the connection.

## Value

A string: the `sub` claim of the connection's token, or for a guest a guest ID that starts with `guest:`.

## Description

The player ID is the same for every connection the player opens, so it's what the room keys a player's things by: private state, entity ownership, [presence](/docs/room/presence) entries and bans. A room holds at most one open connection per player; see the [Description](/docs/room/connection#description) section of `Connection`.

## Examples

### Giving the player a flag of their own

```ts
// flags.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Flag = entity("flag", { x: "f32", y: "f32" }, { writable: ["x", "y"], onOwnerLeave: "delete" });

export default defineRoom({
  schema: defineSchema({ entities: [Flag] }),
  onJoin(connection, { room }) {
    if (room.entities.ownedBy(connection.player, Flag).next().done) {
      room.entities.create(Flag, {}, { owner: connection.player });
    }
  },
});
```

## See also

- [`Entities.ownedBy()`](/docs/room/entities/ownedby)
- [Ownership](/docs/room/guides/ownership)
