---
title: "RoomDefinition: privateRetention property"
description: The privateRetention property of a room definition sets how long a player's private state is kept after the player was last connected.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: property
since: "5.0"
---

The **`privateRetention`** property of a [room definition](/docs/room/room-definition) sets how long a player's private state is kept after the player was last connected, so a room many players pass through doesn't keep everyone's forever.

## Value

A positive number of milliseconds, or `"forever"` to keep private state as long as the room. Defaults to `PRIVATE_RETENTION`, 24 hours.

### Exceptions

`RangeError`
: Thrown if `privateRetention` isn't a positive number of milliseconds or `"forever"`, when [`defineRoom()`](/docs/room/defineroom) checks the definition.

## Description

Private state is kept by player ID, so a player who reconnects or rejoins within the retention gets theirs back. Once a player has been away for `privateRetention` of wall-clock time, hibernated time included, the room drops their private state. The room checks on wake and every 30 seconds. A connection the router holds while the room [sleeps](/docs/room/guides/hibernation#sleeping-rooms) counts as connected, so a sleeping room keeps the private state of the players connected when it slept, however long it sleeps. A player who left before the sleep still has theirs dropped once their retention passes.

Private state that [`room.private(player, { create: true })`](/docs/room/room/private) made for a player who hasn't connected counts its retention from when it was made. With `"forever"`, private state made for an ID that never joins is never dropped, so create it only for IDs you trust.

## Examples

### Keeping a week of progress

A dungeon room keeps each player's floor and gold for a week after they were last connected, rather than the default 24 hours.

```ts
// dungeon.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Progress = entity("progress", { floor: "u8", gold: "u32" });

export default defineRoom({
  schema: defineSchema({ private: Progress }),
  privateRetention: 7 * 24 * 3600_000,
  onJoin(connection, { room }) {
    const progress = room.private(connection);
    if (progress.floor === 0) progress.floor = 1;
  },
});
```

## See also

- [Shared, private and entity state](/docs/room/guides/state-sync#shared-private-and-entity-state)
- [Where player data lives](/docs/room/guides/state-sync#where-player-data-lives)
