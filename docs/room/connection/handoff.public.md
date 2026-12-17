---
title: "Connection: handoff property"
description: The handoff read-only property of the Connection interface is where a handoff brought the connection from, with the data that room gave the player, or null.
section: Room API
order: 1
api: Room API
interface: Connection
kind: property
since: "5.6"
---

The **`handoff`** read-only property of the [`Connection`](/docs/room/connection) interface is where a handoff brought the connection from: the lobby or room that called [`room.handoff()`](/docs/room/room/handoff), and the `data` it gave the player. It's `null` for a connection no handoff brought.

## Value

An object, or `null`. The object has these properties:

`from`
: A string: the ID of the lobby or room the player came from.

`data`
: The `data` that room gave the player in `room.handoff()`, parsed from JSON, or `null` when it gave none. A lobby gives none.

## Description

`handoff` is set before [`onJoin()`](/docs/room/room-definition/onjoin) runs, for the connection that the seat the handoff held lets in, whatever kind of room it is: a new private room, one a quick join picked, or one named by `to.room`. Only the router passes it on, so the player's client can't forge or change it.

A later connection of the same player has `null`, such as a reconnect after a dropped connection, and so does a connection reopened after the room slept. Keep what the room needs from `data` in its own state, such as the player's entity or [private state](/docs/room/room/private), when the player joins.

`data` is what the other room chose to send, so check its shape as you would a client's message if more than one room type hands players to this one.

If the room restarts after a crash, `onJoin()` runs again for each connection, with the same `handoff`, while the room's state is what it last stored. So use `data` to make what the room doesn't have yet, as the example below does, rather than to overwrite what it has: a player who has walked on since arriving would be put back where they arrived.

Rooms on irt.io run the newest room runtime, so `handoff` is set whichever `@irtio/room` version built the game, though the types of one before 5.6 don't have it. Under `irt dev` and in `@irtio/testing`, it needs 5.6 or later. `data` comes as JSON, so an object's keys arrive sorted.

## Examples

### Starting a player where they left the last zone

A zone makes a hero for each player who arrives without one, at the spot the other zone gave, or at its spawn for anyone else. A player who already has a hero keeps it where it is.

```ts
// zone.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Hero = entity("hero", { owner: "string", x: "f32", y: "f32" }, { key: "owner" });

export default defineRoom({
  schema: defineSchema({ entities: [Hero] }),
  onJoin(connection, { room }) {
    if (room.entities.get(Hero, connection.player)) return;
    const at = connection.handoff?.data as { x?: unknown; y?: unknown } | null | undefined;
    const placed = typeof at?.x === "number" && typeof at?.y === "number";
    room.entities.create(Hero, { owner: connection.player, x: placed ? (at.x as number) : 0, y: placed ? (at.y as number) : 0 });
  },
});
```

## See also

- [`Room.handoff()`](/docs/room/room/handoff)
- [`Room.from`](/docs/room/room/from)
- [A world of zones](/docs/room/guides/lobbies#a-world-of-zones), in the lobbies guide
