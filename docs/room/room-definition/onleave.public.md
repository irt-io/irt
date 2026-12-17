---
title: "RoomDefinition: onLeave() hook"
description: The onLeave() hook of a room definition runs when a connection closes, and for each open connection before the room hibernates.
section: Room API
order: 1
api: Room API
interface: RoomDefinition
kind: hook
since: "5.0"
---

The **`onLeave()`** hook of a [room definition](/docs/room/room-definition) runs when a connection closes, a dropped network included, and for each open connection before the room hibernates.

## Syntax

```ts nocheck
defineRoom({
  onLeave(connection, { room, left }) {},
});
```

### Parameters

`connection`
: The [`Connection`](/docs/room/connection) that closed.

`context`
: A `LeaveContext`, a [`HookContext`](/docs/room/hook-context) with `room`, `env` and `signal`, and this property:

  `left`
  : `true` only when the player's client closed with `client.close()`.

### Return value

None, or a `Promise`. A room about to hibernate or go to sleep waits up to 5 seconds for it, and for the data calls it started, awaited or not; otherwise the room doesn't wait for it.

### Exceptions

If `onLeave()` throws, or its promise rejects, the error is logged. The room keeps running.

## Description

`onLeave()` runs:

- when a connection closes, whether the client closed it, its network dropped or the room kicked or banned it
- for the older connection, with close code 4012, when the same player connects again, before [`onJoin()`](/docs/room/room-definition/onjoin) for the new one
- for each open connection before the room hibernates, but not when it goes to sleep
- 10 seconds after a sleeping room wakes, for each connection it saved that didn't come back by then

It never runs after a room host crash. A connection closing isn't the player leaving: the player's presence lasts 10 seconds more, in case it reconnects. To clean up after a player, use [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave), which a dropped network and a quick reconnect don't trigger.

`left` is `false` for a dropped network, a closed tab or reload, a kick or ban, any close by the router, every `onLeave()` before a hibernation or after a wake and a connection that closed while its room slept. A client decides when it leaves, so a player about to lose can leave right before; where that matters, ignore `left` or penalize it. See [Quit or dropped](/docs/room/one-page#quit-or-dropped).

The connection's owner writes that came before it closed are applied first, through [`writes`](/docs/room/room-definition/writes).

## Examples

### Pausing for a dropped player

When a player's network drops, the match pauses until that player joins again. A player who closed their client on purpose doesn't pause it.

```ts
// pause.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Match = entity("match", { paused: "bool", waitingFor: "string" });

export default defineRoom({
  schema: defineSchema({ state: Match }),
  onLeave(connection, { room, left }) {
    if (left) return;
    room.state.paused = true;
    room.state.waitingFor = connection.player;
  },
  onJoin(connection, { room }) {
    if (room.state.waitingFor === connection.player) {
      room.state.paused = false;
      room.state.waitingFor = "";
    }
  },
});
```

## See also

- [`onJoin()`](/docs/room/room-definition/onjoin)
- [`onPlayerLeave()`](/docs/room/room-definition/onplayerleave)
- [Quit or dropped](/docs/room/one-page#quit-or-dropped)
