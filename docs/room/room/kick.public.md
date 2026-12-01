---
title: "Room: kick() method"
description: The kick() method of the Room interface closes a connection with close code 4006; the player can join again.
section: Room API
order: 1
api: Room API
interface: Room
kind: method
since: "5.0"
---

The **`kick()`** method of the [`Room`](/docs/room/room) interface closes a connection with close code 4006, and an optional reason the client can show.

## Syntax

```ts nocheck
kick(connection)
kick(connection, reason)
```

### Parameters

`connection`
: The connection to close. A connection that has already closed is left as it is.

`reason` Optional
: A string the client gets as `IrtError.reason`, at most `MAX_CLOSE_REASON` (123) UTF-8 bytes. Defaults to `""`.

### Return value

None (`undefined`).

### Exceptions

`TypeError`
: Thrown if `reason` isn't a string.

`RangeError`
: Thrown if `reason` is longer than 123 UTF-8 bytes.

## Description

A kicked client doesn't reconnect by itself, but the player can join the room again; to keep them out, use [`ban()`](/docs/room/room/ban). [`onLeave()`](/docs/room/room-definition/onleave) runs for the connection.

A connection kicked before its first state update, as from [`onJoin()`](/docs/room/room-definition/onjoin) before any `await`, never shows in any client's presence. That makes `onJoin()` the place to refuse a player, such as a late joiner to a game that has started.

## Examples

### Removing idle players

Each tick, the room kicks anyone who hasn't sent a message for 2 minutes.

```ts
// idle.ts
import { defineRoom } from "@irtio/room";

const IDLE_MS = 2 * 60_000;

export default defineRoom({
  tickRate: 10,
  onJoin(connection, { room }) {
    connection.data.lastSeen = room.now();
  },
  onMessage(_message, { room, connection }) {
    connection.data.lastSeen = room.now();
  },
  onTick({ room }) {
    for (const connection of room.connections.values()) {
      if (room.now() - connection.data.lastSeen > IDLE_MS) room.kick(connection, "idle for 2 minutes");
    }
  },
});
```

## See also

- [`Room.ban()`](/docs/room/room/ban)
- [Moderation](/docs/hosting/moderation)
- [Errors and close codes](/docs/client/errors), for close code 4006
