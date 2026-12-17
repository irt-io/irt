---
title: "Room: creator property"
description: The creator read-only property of the Room interface is the player whose client created the room, or null.
section: Room API
order: 1
api: Room API
interface: Room
kind: property
since: "5.0"
---

The **`creator`** read-only property of the [`Room`](/docs/room/room) interface is the player ID of the player whose client created the room, or `null`.

## Value

A player ID, or `null`.

## Description

A room has a creator when a player's client created it: through `createRoom()` or `quickJoin()` with a player token, or by connecting to a room that didn't exist, where guests count, with their `guest:` player IDs. `createRoom()` and `quickJoin()` don't send a guest's token, so a room a guest creates with them has no creator, and neither does a room created through the server API or by a handoff. To know which players belong to such a room, record them in `room.state` as they join; see [Seating two players by join code](/docs/guides/no-backend#seating-two-players-by-join-code).

The creator doesn't have to be connected, or ever join. `creator` is the same after every wake.

## Examples

### Letting the creator start the game

Only the player who created the room can move it from waiting to playing.

```ts
// host.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Game = entity("game", { phase: "string" });

export default defineRoom({
  schema: defineSchema({ state: Game }),
  onCreate({ room }) {
    room.state.phase = "waiting";
  },
  onMessage(message, { room, connection }) {
    if (message === "start" && connection.player === room.creator) room.state.phase = "playing";
  },
});
```

## See also

- [`Room.meta`](/docs/room/room/meta)
- [Voice chat](/docs/room/guides/voice), which lets the creator mute players
