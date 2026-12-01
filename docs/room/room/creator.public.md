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

A room has a creator when a player's client created it: through `createRoom()` with a token, a quick join or by connecting to a room that didn't exist. Guests count, with their `guest:` player IDs. A room created through the server API, or by `createRoom()` without a token, has none.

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
- [Proximity voice](/docs/room/guides/voice), which lets the creator mute players
